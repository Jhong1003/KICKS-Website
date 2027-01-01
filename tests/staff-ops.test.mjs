// Staff operations, president only (src/lib/members/ops.js, functions/api/members-admin.js,
// migrations-members/0005_staff_ops.sql) against SQLite (node:sqlite) with every
// migrations-members file, through a D1 stand-in whose batch() is one transaction (as
// D1 runs a batch). Made-up people (<code>@example.test) only.
// Run: node --test tests/staff-ops.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleMembersAdmin, handleWhoami, LOGIN_NOTE } from "../functions/api/members-admin.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { submitApplication, updateRecruitment } from "../src/lib/application/submit.js";
import { ACTIONS, decide, loadActor } from "../src/lib/members/authz.js";
import { createMember, grantRole, assign, setTerm, removeEmail, purgeMember, seasonOrder, seasonOrderSql } from "../src/lib/members/writes.js";
import { parseOp, planOp, buildBatch, runOp, nextSeason, requestHash, taskScopeOk } from "../src/lib/members/ops.js";
import { setLead, setEvaluator } from "../src/lib/application/selection.js";
import { addEmail } from "../src/lib/members/writes.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const NEXT = "FA27";
const ORIGIN = "http://127.0.0.1:8798";
const AT = "2026-12-16T12:00:00Z";

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		sql, args,
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw,
		beforeBatch: null,
		prepare: (sql) => statement(sql),
		async batch(list) {
			if (db.beforeBatch) { const f = db.beforeBatch; db.beforeBatch = null; await f(); }
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	return db;
}

// Made-up staff of SP27: president, vice president, board, managers, a member, an
// inactive vice president.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], tr: ["TR"], td: ["TD"], pr: ["PR"], cl: ["CL"], mm: ["MM"], member: [], old: ["V"] };
const mail = (k) => `${k}@example.test`;
const idOf = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
let n = 0;
const wid = () => `t${++n}`;

async function setup() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	const run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	for (const [k, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) await run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
		if (k === "old") await run(setTerm({ memberId: idOf(k), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: wid() }));
	}
	db.run = run;
	return db;
}

const rows = (db) => ({ all: async (sql, ...p) => (await db.prepare(sql).bind(...p).all()).results });
const actorOf = async (db, k, season = S) => loadActor(rows(db), mail(k), season);
const opId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);
const op = async (db, as, body, current = S) => runOp(db, { opId: opId(), ...body }, { actor: await actorOf(db, as, current), actorEmail: mail(as), current });
const snapshot = (db) => Object.fromEntries(["members", "member_emails", "member_terms", "role_grants", "assignments", "selection_leads",
	"write_claims", "audit_log", "staff_operations", "staff_op_steps", "op_guards"].map((t) => [t, db.raw.prepare(`SELECT * FROM ${t}`).all()]));
const live = (db, memberId, season) => ({
	roles: db.raw.prepare("SELECT role FROM role_grants WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL ORDER BY role").all(memberId, season).map((r) => r.role),
	tasks: db.raw.prepare("SELECT kind || ' ' || scope AS t FROM assignments WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL ORDER BY t").all(memberId, season).map((r) => r.t),
	leads: db.raw.prepare("SELECT track FROM selection_leads WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL").all(memberId, season).map((r) => r.track),
	term: db.raw.prepare("SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2").get(memberId, season)?.status ?? null,
});
const REG = { kind: "register", season: S, name: "New Person", email: "new.person@example.test", roles: ["CL"], tasks: [{ kind: "contact", scope: "club" }], reason: "new_staff", identityChecked: true };

async function application(db) {
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first()).rev;
	const version = (await db.prepare("SELECT version FROM form_active WHERE season = ?1 AND form_code = 'returning_player'").bind(S).first()).version;
	const r = await submitApplication(db, {
		idempotencyKey: "staff-ops-test-key-000000000001", season: S, form: "returning_player", version, rev, turnstileToken: "pass",
		answers: { korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "applicant@example.com", kakao_id: "kakao_test_1", major: "Major",
			academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 }, match_availability: { choice: "four" },
			open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: "Made-up." },
	}, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return (await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(r.body.reference).first()).submission_id;
}

test("0005 adds only its own three tables; 0001–0004 stay as they were", () => {
	const objects = (upTo) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of files.slice(0, upTo)) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	assert.equal(files[4], "0005_staff_ops.sql");
	const before = objects(4), after = objects(5);
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), ["op_guards", "staff_op_steps", "staff_operations"]);
	const sqlText = readFileSync(new URL("0005_staff_ops.sql", MIGRATIONS), "utf8").replace(/--.*$/gm, "");
	assert.doesNotMatch(sqlText, /OR IGNORE|DROP |ALTER |UPDATE |DELETE /i, "adds tables only");
});

// ---- Who may run them; nobody else's rights change ----

test("staff operations are the president's alone; the vice president keeps only the manager audit (recruiting writes are the president's since 2026-12-22)", async () => {
	assert.deepEqual(ACTIONS["members.ops"], { roles: ["H"] });
	const db = await setup();
	for (const k of Object.keys(PEOPLE)) {
		const a = await actorOf(db, k);
		assert.equal(decide(a, "members.ops").allow, k === "h", k);
	}
	const v = await actorOf(db, "v");
	for (const action of ["audit.read_manager", "applications.answers.read", "applications.contacts.read", "applications.academic.read"]) {
		assert.equal(decide(v, action).allow, true, `V keeps ${action}`);
	}
	for (const action of ["recruitment.window.manage", "evaluations.assign", "evaluations.read_all", "evaluations.correct", "evaluations.finalize",
		"selection.leads.manage", "applications.manual_intake", "applications.correct_merge", "applications.withdraw",
		"recruitment.form.edit", "applications.delete", "selection.propose", "selection.finalize", "recruitment.retention.manage", "members.purge", "audit.read_all"]) {
		assert.equal(decide(v, action).allow, false, `V still can't ${action}`);
	}
});

// ---- Registering ----

test("register: one batch — member, address, active term, roles, tasks, operation row, one audit row per step, guards left empty", async () => {
	const db = await setup();
	const r = await op(db, "h", REG);
	assert.equal(r.status, "applied");
	assert.equal(r.steps, 3, "create, CL, contact task");
	assert.match(r.memberId, /^M_[0-9A-Z]{16}$/);
	assert.deepEqual(live(db, r.memberId, S), { roles: ["CL"], tasks: ["contact club"], leads: [], term: "active" });
	const opRow = db.raw.prepare("SELECT * FROM staff_operations").get();
	assert.equal(opRow.actor, idOf("h"));
	assert.equal(opRow.target_member, r.memberId);
	assert.equal(opRow.reason_code, "new_staff");
	assert.ok(opRow.identity_checked_at, "when the president checked the address");
	assert.equal(count(db, "staff_op_steps"), 3);
	assert.equal(count(db, "audit_log", "write_id IN (SELECT write_id FROM staff_op_steps)"), 3);
	assert.equal(count(db, "audit_log", "action = 'ops.register.new_staff' AND target_id = ?1", r.memberId), 1);
	assert.equal(count(db, "op_guards"), 0);
	const audit = db.raw.prepare("SELECT * FROM audit_log").all();
	assert.ok(!JSON.stringify(audit).includes("example.test") && !JSON.stringify(audit).includes("New Person"), "ids and codes only in the audit log");
	assert.ok(!JSON.stringify(db.raw.prepare("SELECT * FROM staff_operations").all()).includes("example.test"));
});

test("register: refused shapes and states write nothing", async () => {
	const db = await setup();
	const appId = await application(db);
	const before = snapshot(db);
	const cases = [
		[{ ...REG, identityChecked: false }, "invalid"],
		[{ ...REG, identityChecked: "yes" }, "invalid"],
		[{ ...REG, roles: [] }, "invalid"],
		[{ ...REG, roles: ["XX"] }, "invalid"],
		[{ ...REG, roles: ["CL", "CL"] }, "invalid"],
		[{ ...REG, email: "not-an-address" }, "invalid"],
		[{ ...REG, name: "   " }, "invalid"],
		[{ ...REG, tasks: [{ kind: "contact", scope: "*" }] }, "invalid"],
		[{ ...REG, tasks: [{ kind: "evaluator", scope: "club" }] }, "invalid"],
		[{ ...REG, tasks: [{ kind: "intake", scope: `app:${appId}` }] }, "invalid"],
		[{ ...REG, tasks: [{ kind: "contact", scope: "club", extra: 1 }] }, "invalid"],
		[{ ...REG, season: "SP28" }, "invalid"],
		[{ ...REG, season: "FA26" }, "invalid"],
		[{ ...REG, reason: "left" }, "invalid"],
		[{ ...REG, memberId: idOf("cl") }, "invalid"],
		[{ ...REG, email: mail("cl") }, "email_taken"],
		[{ ...REG, email: "  CL@Example.TEST " }, "email_taken"],
		[{ ...REG, tasks: [{ kind: "contact", scope: `app:${"0".repeat(32)}` }] }, "no_application"],
		// Only the president evaluates: an evaluator task for a manager is refused before anything else.
		[{ ...REG, tasks: [{ kind: "evaluator", scope: `app:${appId}` }] }, "evaluator_president"],
	];
	for (const [body, status] of cases) assert.equal((await op(db, "h", body)).status, status, JSON.stringify(body));
	assert.deepEqual(snapshot(db), before);
	const ok = await op(db, "h", { ...REG, tasks: [{ kind: "contact", scope: `app:${appId}` }, { kind: "withdrawal", scope: `app:${appId}` }, { kind: "intake", scope: "player" }] });
	assert.equal(ok.status, "applied");
});

test("an operation id runs once: the same request again is answered from the first run, another request with it is refused", async () => {
	const db = await setup();
	const id = opId();
	const actor = await actorOf(db, "h");
	const first = await runOp(db, { ...REG, opId: id }, { actor, actorEmail: mail("h"), current: S });
	assert.equal(first.status, "applied");
	const after = snapshot(db);
	const again = await runOp(db, { ...REG, opId: id }, { actor, actorEmail: mail("h"), current: S });
	assert.deepEqual(again, { status: "done_before", opId: id, memberId: first.memberId });
	// Keys in another order are the same request.
	const reordered = Object.fromEntries(Object.entries({ ...REG, opId: id }).reverse());
	assert.equal((await runOp(db, reordered, { actor, actorEmail: mail("h"), current: S })).status, "done_before");
	assert.equal((await runOp(db, { ...REG, opId: id, name: "Someone Else" }, { actor, actorEmail: mail("h"), current: S })).status, "conflict");
	assert.deepEqual(snapshot(db), after);
	assert.equal(await requestHash({ a: 1, b: { d: 2, c: 3 }, opId: "x" }), await requestHash({ b: { c: 3, d: 2 }, a: 1, opId: "y" }));
});

test("two copies of one registration racing: one runs, the other is answered from it", async () => {
	const db = await setup();
	const id = opId();
	const actor = await actorOf(db, "h");
	const body = { ...REG, opId: id };
	// The second copy looks at the database before the first one's batch has run.
	const parsed = parseOp(body, S).op;
	const planB = await planOp(db, parsed, { actor, actorEmail: mail("h"), current: S });
	const a = await runOp(db, body, { actor, actorEmail: mail("h"), current: S });
	assert.equal(a.status, "applied");
	const { list } = buildBatch(parsed, planB, { actor, actorEmail: mail("h"), current: S, hash: await requestHash(body) });
	const before = snapshot(db);
	await assert.rejects(db.batch(list.map(([sql, p]) => db.prepare(sql).bind(...p))));
	assert.deepEqual(snapshot(db), before, "the losing copy wrote nothing");
	assert.equal(count(db, "members", "display_name = 'New Person'"), 1);
});

// ---- All or nothing ----

test("a check failing inside the batch rolls back everything: steps, operation row, audit rows, claimed write ids", async () => {
	const db = await setup();
	// 1. Someone else gives the same role in between the look and the batch: that step changes nothing.
	const before1 = snapshot(db);
	db.beforeBatch = () => db.run(grantRole({ memberId: idOf("mm"), season: S, role: "PR", by: "setup", at: AT, writeId: wid() }));
	const r1 = await op(db, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [{ kind: "contact", scope: "match" }], reason: "role_change" });
	assert.equal(r1.status, "stale");
	assert.equal(count(db, "staff_operations"), 0);
	assert.equal(count(db, "assignments", "member_id = ?1", idOf("mm")), 0, "the task step was rolled back with it");
	assert.equal(count(db, "audit_log") - before1.audit_log.length, 1, "only the outside grant's own audit row");
	assert.equal(count(db, "write_claims") - before1.write_claims.length, 1, "no write id of the failed batch was kept");
	assert.equal(count(db, "op_guards"), 0);
	// 2. The president loses H in between: the first check stops it.
	const db2 = await setup();
	await op(db2, "h", { kind: "grant", season: S, memberId: idOf("v"), roles: ["H"], tasks: [], reason: "handover" });
	const before2 = snapshot(db2);
	db2.beforeBatch = () => db2.run(setTerm({ memberId: idOf("h"), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: wid() }));
	const r2 = await op(db2, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change" });
	assert.equal(r2.status, "stale");
	assert.deepEqual(live(db2, idOf("mm"), S).roles, ["MM"]);
	assert.equal(count(db2, "staff_operations"), before2.staff_operations.length);
	// 3. The target loses their last staff role in between: a task can't go to a non-staff member.
	const db3 = await setup();
	db3.beforeBatch = () => db3.prepare("UPDATE role_grants SET revoked_at = ?1, revoked_by = 'setup' WHERE member_id = ?2").bind(AT, idOf("cl")).run();
	const r3 = await op(db3, "h", { kind: "grant", season: S, memberId: idOf("cl"), roles: [], tasks: [{ kind: "contact", scope: "club" }], reason: "role_change" });
	assert.equal(r3.status, "stale");
	assert.equal(count(db3, "assignments", "member_id = ?1", idOf("cl")), 0);
});

test("a batch never runs twice: its write ids and operation id are claimed once", async () => {
	const db = await setup();
	const actor = await actorOf(db, "h");
	const body = { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change", opId: opId() };
	const parsed = parseOp(body, S).op;
	const plan = await planOp(db, parsed, { actor, actorEmail: mail("h"), current: S });
	const { list } = buildBatch(parsed, plan, { actor, actorEmail: mail("h"), current: S, hash: await requestHash(body) });
	const stmts = () => list.map(([sql, p]) => db.prepare(sql).bind(...p));
	await db.batch(stmts());
	const after = snapshot(db);
	await assert.rejects(db.batch(stmts()));
	assert.deepEqual(snapshot(db), after);
});

test("round-1 fixes: an offboard in between stops a planned grant, an evaluator task and a track lead", async () => {
	// A role-only grant planned before an offboard, run after it: stale, nothing written.
	const db = await setup();
	await op(db, "h", { kind: "grant", season: S, memberId: idOf("v"), roles: ["H"], tasks: [], reason: "handover" });
	db.beforeBatch = async () => assert.equal((await op(db, "v", { kind: "offboard", memberId: idOf("mm"), reason: "left" })).status, "applied");
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change" })).status, "stale");
	assert.deepEqual(live(db, idOf("mm"), S), { roles: [], tasks: [], leads: [], term: "inactive" });
	// Next semester (no term yet): a grant planned before the offboard can't create an active term after it.
	await op(db, "h", { kind: "grant", season: NEXT, memberId: idOf("cl"), roles: ["CL"], tasks: [], reason: "role_change" });
	db.beforeBatch = async () => assert.equal((await op(db, "v", { kind: "offboard", memberId: idOf("cl"), reason: "left" })).status, "applied");
	assert.equal((await op(db, "h", { kind: "grant", season: NEXT, memberId: idOf("cl"), roles: ["PR"], tasks: [], reason: "role_change" })).status, "stale");
	assert.deepEqual(live(db, idOf("cl"), NEXT), { roles: [], tasks: [], leads: [], term: "inactive" });
	// The president's evaluator and lead writes: checked again inside the write. Only a president
	// can be named evaluator (2026-12-22), so the one offboarded in between is the second president, v.
	const appId = await application(db);
	const h = await actorOf(db, "h");
	db.beforeBatch = async () => assert.equal((await op(db, "h", { kind: "offboard", memberId: idOf("v"), reason: "left" })).status, "applied");
	assert.equal(await setEvaluator(db, { actor: h, roleSeason: S, season: S, submissionId: appId, memberId: idOf("v"), on: true }), "no_change");
	assert.equal(count(db, "assignments", "member_id = ?1 AND revoked_at IS NULL", idOf("v")), 0);
	db.beforeBatch = async () => assert.equal((await op(db, "h", { kind: "offboard", memberId: idOf("td"), reason: "left" })).status, "applied");
	assert.equal(await setLead(db, { actor: h, roleSeason: S, memberId: idOf("td"), track: "player", on: true }), "no_change");
	assert.equal(count(db, "selection_leads", "member_id = ?1", idOf("td")), 0);
	// Unchanged for an active staff member; a staff member who isn't president is never named evaluator.
	assert.equal(await setEvaluator(db, { actor: h, roleSeason: S, season: S, submissionId: appId, memberId: idOf("mm"), on: true }), "not_staff", "mm was offboarded above");
	assert.equal(await setEvaluator(db, { actor: h, roleSeason: S, season: S, submissionId: appId, memberId: idOf("md"), on: true }), "not_staff");
	assert.equal(count(db, "assignments", "member_id = ?1 AND kind = 'evaluator' AND revoked_at IS NULL", idOf("md")), 0);
	assert.equal(await setEvaluator(db, { actor: h, roleSeason: S, season: S, submissionId: appId, memberId: idOf("h"), on: true }), "applied");
	assert.equal(await setLead(db, { actor: h, roleSeason: S, memberId: idOf("tr"), track: "club", on: true }), "applied");
	// Reactivating someone offboarded above works: nothing slipped in.
	assert.equal((await op(db, "h", { kind: "reactivate", season: S, memberId: idOf("v"), reason: "returning" })).status, "applied");
});

test("round-1 fixes: the exact signed-in address must still be live; an unknown database error is not called stale", async () => {
	const db = await setup();
	await db.run(addEmail({ memberId: idOf("h"), email: "h.second@example.test", by: "setup", at: AT, writeId: wid() }));
	db.beforeBatch = () => db.run(removeEmail({ memberId: idOf("h"), email: mail("h"), season: S, by: "setup", at: AT, writeId: wid() }));
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change" })).status, "stale",
		"signed in with an address removed a moment ago: refused, though the member still has another");
	assert.deepEqual(live(db, idOf("mm"), S).roles, ["MM"]);
	// A failure that isn't a failed check: thrown (the API answers 503 and the page keeps the id).
	const db2 = await setup();
	const realBatch = db2.batch;
	db2.batch = async () => { throw new Error("network connection lost"); };
	await assert.rejects(op(db2, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change" }), /network/);
	const r = await call(db2, "h", "op", { body: { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change", opId: opId() } });
	assert.equal(r.status, 503);
	db2.batch = realBatch;
	assert.equal(count(db2, "staff_operations"), 0);
});

test("round-1 fixes: a refusal after a copy of the same request finished is answered from that copy; non-string values are refused", async () => {
	const db = await setup();
	const body = { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change", opId: opId() };
	const actor = await actorOf(db, "h");
	assert.equal((await runOp(db, body, { actor, actorEmail: mail("h"), current: S })).status, "applied");
	// The second copy's first look missed the finished one (it was still running then).
	const prepare = db.prepare;
	let hide = true;
	db.prepare = (sql) => {
		const st = prepare(sql);
		if (hide && sql.includes("FROM staff_operations WHERE op_id")) { hide = false; return { bind: () => ({ first: async () => null }) }; }
		return st;
	};
	assert.equal((await runOp(db, body, { actor, actorEmail: mail("h"), current: S })).status, "done_before", "not 'already'");
	db.prepare = prepare;
	for (const bad of [{ opId: [body.opId] }, { memberId: [idOf("mm")] }, { season: [S] }, { reason: ["role_change"] }, { roles: [["PR"]] }, { kind: ["grant"] }]) {
		assert.equal(parseOp({ ...body, ...bad }, S).error, "invalid", JSON.stringify(bad));
	}
	assert.equal(parseOp({ ...REG, opId: opId(), email: ["x@example.test"] }, S).error, "invalid");
});

// ---- The last president ----

test("the last usable president: revoke and offboard are refused, also when the page's look is bypassed", async () => {
	const db = await setup();
	const before = snapshot(db);
	assert.equal((await op(db, "h", { kind: "revoke", season: S, memberId: idOf("h"), roles: ["H"], tasks: [], reason: "role_change" })).status, "last_president");
	assert.equal((await op(db, "h", { kind: "offboard", memberId: idOf("h"), reason: "left" })).status, "last_president");
	assert.deepEqual(snapshot(db), before);
	// The batch itself refuses too (a plan built while a second president still existed).
	await op(db, "h", { kind: "grant", season: S, memberId: idOf("v"), roles: ["H"], tasks: [], reason: "handover" });
	const actor = await actorOf(db, "h");
	const body = { kind: "offboard", memberId: idOf("h"), reason: "left", opId: opId() };
	const parsed = parseOp(body, S).op;
	const plan = await planOp(db, parsed, { actor, actorEmail: mail("h"), current: S });
	assert.ok(!plan.refuse);
	await db.run(setTerm({ memberId: idOf("v"), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: wid() }));
	const mid = snapshot(db);
	const { list } = buildBatch(parsed, plan, { actor, actorEmail: mail("h"), current: S, hash: await requestHash(body) });
	await assert.rejects(db.batch(list.map(([sql, p]) => db.prepare(sql).bind(...p))));
	assert.deepEqual(snapshot(db), mid);
	assert.deepEqual(live(db, idOf("h"), S).roles, ["H"]);
});

test("with a second president, the first may step down; addresses and purge keep the current and later semesters' last president", async () => {
	const db = await setup();
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("v"), roles: ["H"], tasks: [], reason: "handover" })).status, "applied");
	assert.equal((await op(db, "h", { kind: "revoke", season: S, memberId: idOf("h"), roles: ["H"], tasks: [], reason: "handover" })).status, "applied");
	assert.deepEqual(live(db, idOf("h"), S).roles, []);
	assert.equal(decide(await actorOf(db, "h"), "members.ops").allow, false, "no longer a president: no more operations");
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("mm"), roles: ["PR"], tasks: [], reason: "role_change" })).status, "stale");
});

test("handover: next semester's president is named ahead; old semesters never block, later ones always count", async () => {
	const db = await setup();
	const r = await op(db, "h", { ...REG, season: NEXT, name: "Next President", email: "nh@example.test", roles: ["H"], tasks: [], reason: "handover" });
	assert.equal(r.status, "applied");
	const nh = r.memberId;
	assert.deepEqual(live(db, nh, NEXT), { roles: ["H"], tasks: [], leads: [], term: "active" });
	// While SP27 is current, NH is FA27's only president: their only address and a purge are refused.
	const rm = await db.run(removeEmail({ memberId: nh, email: "nh@example.test", season: S, by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal(rm[1].meta.changes, 0, "last later-semester president's address kept");
	const pg = await db.run(purgeMember({ memberId: nh, reasonCode: "request", season: S, by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal(pg[1].meta.changes, 0, "last later-semester president kept");
	assert.equal((await op(db, "h", { kind: "offboard", memberId: nh, reason: "correction" })).status, "last_president");
	assert.equal((await op(db, "h", { kind: "revoke", season: NEXT, memberId: nh, roles: ["H"], tasks: [], reason: "correction" })).status, "last_president");
	// The current president can't run the club from FA27 until KICKS_CURRENT_SEASON moves; NH can't before.
	assert.equal(decide(await actorOf(db, "nh", S), "members.ops").allow, false, "not a president of SP27");
	assert.equal(decide(await actorOf(db, "nh", NEXT), "members.ops").allow, true);
	assert.equal(decide(await actorOf(db, "h", NEXT), "members.ops").allow, false, "SP27's president is nobody in FA27");
	// After the switch: NH runs operations; SP27's grants block nothing.
	assert.equal((await op(db, "nh", { kind: "grant", season: NEXT, memberId: idOf("v"), roles: ["V"], tasks: [], reason: "role_change" }, NEXT)).status, "applied");
	const pgOld = await db.run(purgeMember({ memberId: idOf("h"), reasonCode: "request", season: NEXT, by: nh, at: AT, writeId: wid() }));
	assert.equal(pgOld[1].meta.changes, 1, "an old semester's president is no obstacle");
	// A second FA27 president frees NH.
	assert.equal((await op(db, "nh", { kind: "grant", season: NEXT, memberId: idOf("v"), roles: ["H"], tasks: [], reason: "handover" }, NEXT)).status, "applied");
	assert.equal((await op(db, "nh", { kind: "offboard", memberId: nh, reason: "handover" }, NEXT)).status, "applied");
});

test("semester order is by time, not text: SP27 < FA27 < SP28, in JavaScript and SQL alike", async () => {
	const db = await setup();
	const codes = ["FA26", "SP27", "FA27", "SP28", "FA99", "SP00"];
	for (const c of codes) {
		const sqlValue = db.raw.prepare(`SELECT ${seasonOrderSql("?1")} AS n`).get(c).n;
		assert.equal(Number(sqlValue), seasonOrder(c), c);
	}
	assert.ok(seasonOrder("SP27") < seasonOrder("FA27") && seasonOrder("FA27") < seasonOrder("SP28"));
	assert.ok("FA27" < "SP27", "text order would get it wrong");
	assert.equal(nextSeason("SP27"), "FA27");
	assert.equal(nextSeason("FA27"), "SP28");
	assert.equal(nextSeason("FA99"), null, "no SP100");
	assert.equal(seasonOrder("SU27"), null);
	assert.equal(db.raw.prepare(`SELECT ${seasonOrderSql("?1")} AS n`).get("SU27").n, null);
	assert.equal(parseOp({ ...REG, opId: opId(), season: "FA27" }, "SP27").op.season, "FA27");
	assert.equal(parseOp({ ...REG, opId: opId(), season: "SP28" }, "SP27").error, "invalid", "two semesters ahead");
	assert.equal(parseOp({ ...REG, opId: opId(), season: "SP28" }, "FA27").op.season, "SP28");
	assert.equal(parseOp({ ...REG, opId: opId(), season: "FA27" }, "SP28").error, "invalid", "the past");
});

// ---- Offboarding and coming back ----

test("offboard takes every right of this and later semesters (roles, tasks, track leads, terms); coming back restores none", async () => {
	const db = await setup();
	const appId = await application(db);
	const md = idOf("md");
	await op(db, "h", { kind: "grant", season: S, memberId: md, roles: ["PR"], tasks: [{ kind: "contact", scope: "pr" }, { kind: "evaluator", scope: `app:${appId}` }], reason: "role_change" });
	await op(db, "h", { kind: "grant", season: NEXT, memberId: md, roles: ["MD"], tasks: [{ kind: "intake", scope: "player" }], reason: "role_change" });
	for (const season of [S, NEXT]) await db.prepare("INSERT INTO selection_leads (member_id, season, track, assigned_at, assigned_by) VALUES (?1, ?2, 'player', ?3, 'setup')").bind(md, season, AT).run();
	// An earlier semester's rows stay as they were.
	await db.run(setTerm({ memberId: md, season: "FA26", status: "active", from: null, by: "setup", at: AT, writeId: wid() }));
	await db.run(grantRole({ memberId: md, season: "FA26", role: "MD", by: "setup", at: AT, writeId: wid() }));
	const r = await op(db, "h", { kind: "offboard", memberId: md, reason: "left" });
	assert.equal(r.status, "applied");
	for (const season of [S, NEXT]) assert.deepEqual(live(db, md, season), { roles: [], tasks: [], leads: [], term: "inactive" }, season);
	assert.deepEqual(live(db, md, "FA26"), { roles: ["MD"], tasks: [], leads: [], term: "active" }, "the past untouched");
	assert.equal(count(db, "audit_log", "write_id IN (SELECT write_id FROM staff_op_steps WHERE op_id = ?1)", (db.raw.prepare("SELECT op_id FROM staff_operations WHERE kind = 'offboard'").get()).op_id), r.steps);
	const actor = await actorOf(db, "md");
	assert.equal(actor.active, false);
	for (const action of Object.keys(ACTIONS)) assert.equal(decide(actor, action, { track: "player", applicationId: appId }).allow, false, action);
	// Nothing to do twice.
	assert.equal((await op(db, "h", { kind: "offboard", memberId: md, reason: "left" })).status, "no_change");
	// Coming back: active again, no right comes back with it.
	assert.equal((await op(db, "h", { kind: "reactivate", season: S, memberId: md, reason: "returning" })).status, "applied");
	assert.deepEqual(live(db, md, S), { roles: [], tasks: [], leads: [], term: "active" });
	assert.equal((await op(db, "h", { kind: "reactivate", season: S, memberId: md, reason: "returning" })).status, "not_inactive");
	assert.equal(decide(await actorOf(db, "md"), "applications.answers.read").allow, false, "no STAFF view until a role is given again");
	assert.equal((await op(db, "h", { kind: "grant", season: NEXT, memberId: md, roles: ["MD"], tasks: [], reason: "role_change" })).status, "inactive", "inactive semesters need reactivating first");
});

test("grant and revoke: held twice / not held / tasks only to staff, and an existing member is added to the next semester", async () => {
	const db = await setup();
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("cl"), roles: ["CL"], tasks: [], reason: "role_change" })).status, "already");
	assert.equal((await op(db, "h", { kind: "revoke", season: S, memberId: idOf("cl"), roles: ["PR"], tasks: [], reason: "role_change" })).status, "not_held");
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("member"), roles: [], tasks: [{ kind: "contact", scope: "club" }], reason: "role_change" })).status, "not_staff");
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: `M_NOBODY${"0".repeat(10)}`, roles: ["PR"], tasks: [], reason: "role_change" })).status, "not_found");
	assert.equal((await op(db, "h", { kind: "grant", season: S, memberId: idOf("cl"), roles: [], tasks: [], reason: "role_change" })).status, "invalid");
	const next = await op(db, "h", { kind: "grant", season: NEXT, memberId: idOf("cl"), roles: ["CL"], tasks: [{ kind: "contact", scope: "club" }], reason: "role_change" });
	assert.equal(next.status, "applied");
	assert.equal(next.steps, 3, "an active FA27 term, the role, the task");
	assert.deepEqual(live(db, idOf("cl"), NEXT), { roles: ["CL"], tasks: ["contact club"], leads: [], term: "active" });
	const rv = await op(db, "h", { kind: "revoke", season: NEXT, memberId: idOf("cl"), roles: ["CL"], tasks: [{ kind: "contact", scope: "club" }], reason: "correction" });
	assert.equal(rv.status, "applied");
	assert.deepEqual(live(db, idOf("cl"), NEXT).roles, []);
	assert.equal(count(db, "op_guards"), 0);
	assert.equal(taskScopeOk("contact", "*"), false);
	assert.equal(taskScopeOk("withdrawal", "player"), true);
});

// ---- HTTP ----

const signIn = (req) => req.headers.get("X-Test-As") ? mail(req.headers.get("X-Test-As")) : null;
async function call(db, as, path, { body, method = body === undefined ? "GET" : "POST", headers = {}, env = {}, deps } = {}) {
	const req = new Request(`${ORIGIN}/api/members/admin/${path}`, {
		method,
		body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
		headers: {
			...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Members-Admin": "1", "Content-Type": "application/json" } : {}),
			"Sec-Fetch-Site": "same-origin", ...(as ? { "X-Test-As": as } : {}), ...headers,
		},
	});
	const res = await handleMembersAdmin(req, { MEMBERS_DB: db, ...env }, deps ?? { signedInEmail: signIn, roleSeason: S });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
}

test("HTTP: every route is the president's; everyone else, signed out or inactive is refused and nothing changes", async () => {
	const db = await setup();
	const before = snapshot(db);
	for (const k of [...Object.keys(PEOPLE), "nobody"]) {
		for (const [path, body] of [["me"], ["staff"], ["operations"], ["audit"], ["op", { ...REG, opId: opId() }]]) {
			const r = await call(db, k, path, { body });
			assert.equal(r.status, k === "h" ? 200 : 403, `${k} ${path} ${r.text}`);
			assert.equal(r.headers.get("Cache-Control"), "no-store");
			if (k === "h" && path === "op") break;
		}
	}
	assert.equal((await call(db, null, "me")).status, 401);
	const after = snapshot(db);
	assert.equal(after.members.length, before.members.length + 1, "only the president's registration went in");
	const staff = await call(db, "h", "staff");
	assert.deepEqual(staff.body.seasons, [S, NEXT]);
	assert.equal(staff.body.presidents[S], 1);
	assert.equal(staff.body.presidents[NEXT], 0);
	assert.ok(staff.body.people.some((p) => p.emails.includes("new.person@example.test")));
	const audit = await call(db, "h", "audit");
	assert.equal(audit.body.scope, "all");
	const ops = await call(db, "h", "operations");
	assert.equal(ops.body.operations.length, 1);
	assert.equal(ops.body.operations[0].steps, 3);
});

test("HTTP: request checks, answers for refusals, and the server's semester only", async () => {
	const db = await setup();
	const body = { ...REG, opId: opId() };
	assert.equal((await call(db, "h", "op", { body, headers: { Origin: "https://evil.example" } })).status, 403);
	assert.equal((await call(db, "h", "op", { body, headers: { "X-Kicks-Members-Admin": "0" } })).status, 403);
	assert.equal((await call(db, "h", "op", { body, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
	assert.equal((await call(db, "h", "staff", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
	assert.equal((await call(db, "h", "op", { body, headers: { "Content-Type": "text/plain" } })).status, 415);
	assert.equal((await call(db, "h", "op", { body: "{not json" })).status, 400);
	assert.equal((await call(db, "h", "op", { body: { ...body, name: "x".repeat(20000) } })).status, 413);
	assert.equal((await call(db, "h", "op", { body: { ...body, season: "FA30" } })).status, 400);
	assert.equal((await call(db, "h", "nope")).status, 404);
	assert.equal((await call(db, "h", "op")).status, 405);
	assert.equal(count(db, "staff_operations"), 0);
	const ok = await call(db, "h", "op", { body });
	assert.equal(ok.status, 200);
	assert.equal(ok.body.result, "applied");
	assert.equal((await call(db, "h", "op", { body })).body.result, "done_before");
	assert.equal((await call(db, "h", "op", { body: { ...body, name: "Other" } })).status, 409);
	assert.equal((await call(db, "h", "op", { body: { ...REG, opId: opId() } })).body.code, "email_taken");
	assert.equal((await call(db, "h", "op", { body: { kind: "offboard", memberId: idOf("h"), reason: "left", opId: opId() } })).body.code, "last_president");
	// The semester comes from the server: none set = 503, whatever the request says.
	assert.equal((await call(db, "h", "me", { deps: { signedInEmail: signIn } })).status, 503);
	assert.equal((await call(db, "h", "me", { deps: { signedInEmail: signIn }, env: { KICKS_CURRENT_SEASON: S } })).status, 200);
	assert.equal((await call(db, "h", "me", { deps: { signedInEmail: signIn }, env: { KICKS_CURRENT_SEASON: NEXT } })).status, 403, "SP27's president is nobody in FA27");
	// A lookup that fails refuses.
	const broken = { prepare: () => { throw new Error("down"); } };
	assert.equal((await call(broken, "h", "me")).status, 503);
	assert.equal((await call(db, "h", "me", { env: { MEMBERS_DB: undefined } })).status, 503);
});

test("default sign-in is this API's own Access app only; the address check answers the address and nothing else", async () => {
	const db = await setup();
	for (const headers of [{}, { Cookie: "kicks-local-as=H" }, { "X-Test-As": "h" }]) {
		const req = new Request(`${ORIGIN}/api/members/admin/me`, { headers: { "Sec-Fetch-Site": "same-origin", ...headers } });
		assert.equal((await handleMembersAdmin(req, { MEMBERS_DB: db, KICKS_CURRENT_SEASON: S, RECRUIT_ACCESS_AUD: "recruit-aud" })).status, 401, JSON.stringify(headers));
	}
	const src = readFileSync(new URL("../functions/api/members-admin.js", import.meta.url), "utf8");
	assert.doesNotMatch(src, /kicks-local-as|example\.test|DEV_EMAIL|console\.|process\.env/);
	assert.match(src, /accessEmail\(request, \{ \.\.\.env, ACCESS_AUD: env\?\.STAFF_ACCESS_AUD \}, null\)/);
	assert.match(src, /accessEmail\(request, \{ \.\.\.env, ACCESS_AUD: env\?\.RECRUIT_ACCESS_AUD \}, null\)/);
	const who = (headers, deps) => handleWhoami(new Request(`${ORIGIN}/api/recruit/admin/whoami`, { headers }), {}, deps);
	const known = await who({ "Sec-Fetch-Site": "none" }, { signedInEmail: () => "someone.new@example.test" });
	assert.equal(known.status, 200);
	assert.deepEqual(await known.json(), { ok: true, email: "someone.new@example.test" }, "the address only: no member id, no roles");
	assert.equal((await who({ "Sec-Fetch-Site": "cross-site" }, { signedInEmail: () => "x@example.test" })).status, 403);
	assert.equal((await who({}, undefined)).status, 401, "no Access token = no address");
	assert.equal((await handleWhoami(new Request(`${ORIGIN}/api/recruit/admin/whoami`, { method: "POST" }), {})).status, 405);
});

test("login: a plain note for any visitor, before every check, reading nothing; only GET", async () => {
	const broken = { prepare: () => { throw new Error("must not be read"); } };
	for (const headers of [{}, { "Sec-Fetch-Site": "none" }, { "Sec-Fetch-Site": "cross-site" }]) {
		const res = await handleMembersAdmin(new Request(`${ORIGIN}/api/members/admin/login`, { headers }), { MEMBERS_DB: broken }, {});
		assert.equal(res.status, 200);
		assert.match(res.headers.get("Content-Type"), /^text\/plain/);
		assert.equal(res.headers.get("Cache-Control"), "no-store");
		assert.equal(await res.text(), LOGIN_NOTE);
	}
	const post = await handleMembersAdmin(new Request(`${ORIGIN}/api/members/admin/login`, { method: "POST", body: "{}" }), { MEMBERS_DB: broken }, {});
	assert.equal(post.status, 405);
	assert.doesNotMatch(LOGIN_NOTE, /@/);
});
