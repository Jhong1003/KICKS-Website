// The first president and recovery (src/lib/members/recovery.js, functions/api/
// members-recovery.js, migrations-members/0007_recovery.sql) against SQLite (node:sqlite)
// with every migrations-members file, through a D1 stand-in whose batch() is one
// transaction (as D1 runs a batch). Made-up people (<code>@example.test) only.
// Run: node --test tests/members-recovery.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleMembersRecovery, handleClaim } from "../functions/api/members-recovery.js";
import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { createMember, grantRole, setTerm, assign } from "../src/lib/members/writes.js";
import {
	recoveryOpen, parseRecovery, planRecovery, buildRecoveryBatch, runRecovery, loadOperator, claimAddress, recordSignin, emailHash,
	MAX_OPEN_MS, CLAIM_MINUTES,
} from "../src/lib/members/recovery.js";
import { requestHash } from "../src/lib/members/ops.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const ORIGIN = "http://127.0.0.1:8798";
const AT = "2026-12-16T12:00:00Z";
const mail = (k) => `${k}@example.test`;
const idOf = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const opId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
let n = 0;
const wid = () => `t${++n}`;
const soon = () => new Date(Date.now() + 2 * 3600 * 1000).toISOString();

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
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}

/** An empty members database (every migration, nobody in it). */
function empty() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	return wrap(raw);
}

/** Made-up members (no H): roles this semester. */
async function addPeople(db, people) {
	for (const [k, roles] of Object.entries(people)) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
}

const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);
const SNAP_TABLES = ["members", "member_emails", "member_terms", "role_grants", "assignments", "selection_leads", "write_claims", "audit_log",
	"recovery_state", "recovery_operations", "recovery_evidence", "recovery_op_steps", "recovery_claims", "recovery_signins", "op_guards", "staff_operations"];
const snapshot = (db) => Object.fromEntries(SNAP_TABLES.map((t) => [t, db.raw.prepare(`SELECT * FROM ${t}`).all()]));
const liveRoles = (db, k) => db.raw.prepare("SELECT role FROM role_grants WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL ORDER BY role").all(idOf(k), S).map((r) => r.role);
const liveEmails = (db, k) => db.raw.prepare("SELECT email FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL ORDER BY email").all(idOf(k)).map((r) => r.email);
const state = (db) => db.raw.prepare("SELECT * FROM recovery_state").get() ?? null;

/** The operator's member id after a bootstrap. */
const operatorId = (db) => state(db).operator_member;
/** The operator's own H gone the ordinary way (a staff operation, here set directly): recovery never takes it. */
const dropOperatorH = (db) => db.raw.exec(`UPDATE role_grants SET revoked_at = '2026-12-16T13:00:00Z', revoked_by = 'setup'
	WHERE member_id = '${operatorId(db)}' AND role = 'H' AND revoked_at IS NULL`);

/** A recovery request through the HTTP handler, signed in as `as` (an address), path open unless `until` says otherwise. */
async function rec(db, path, { as = mail("op"), body, method = body === undefined ? "GET" : "POST", headers = {}, until = soon(), env = {} } = {}) {
	const req = new Request(`${ORIGIN}/api/members/recovery/${path}`, {
		method,
		body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
		headers: {
			...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Members-Recovery": "1", "Content-Type": "application/json" } : {}),
			"Sec-Fetch-Site": "same-origin", ...headers,
		},
	});
	const res = await handleMembersRecovery(req, { MEMBERS_DB: db, ...env }, { signedInEmail: () => as, roleSeason: S, recoveryUntil: until });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
}
const op = (db, body, opts = {}) => rec(db, "op", { ...opts, body: { opId: opId(), ...body } });
const EV1 = ["in_person"];
const EV2 = ["video_call", "club_channel"];

/** Staff (/api/members/admin/*) and recruiting (/api/recruit/admin/*) requests, signed in as `as`. */
async function staff(db, path, as, body) {
	const method = body === undefined ? "GET" : "POST";
	const req = new Request(`${ORIGIN}/api/members/admin/${path}`, {
		method, body: body === undefined ? undefined : JSON.stringify(body),
		headers: { "Sec-Fetch-Site": "same-origin", ...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Members-Admin": "1", "Content-Type": "application/json" } : {}) },
	});
	const res = await handleMembersAdmin(req, { MEMBERS_DB: db }, { signedInEmail: () => as, roleSeason: S });
	return { status: res.status, body: await res.json() };
}
async function recruit(db, path, as) {
	const req = new Request(`${ORIGIN}/api/recruit/admin/${path}`, { headers: { "Sec-Fetch-Site": "same-origin" } });
	const res = await handleRecruitAdmin(req, { MEMBERS_DB: db }, { signedInEmail: () => as, roleSeason: S });
	return { status: res.status, body: await res.json() };
}
async function claim(db, as, { until = soon(), body = {} } = {}) {
	const req = new Request(`${ORIGIN}/api/recruit/admin/claim`, {
		method: "POST", body: JSON.stringify(body),
		headers: { Origin: ORIGIN, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
	});
	const res = await handleClaim(req, { MEMBERS_DB: db }, { signedInEmail: () => as, recoveryUntil: until });
	return { status: res.status, body: await res.json() };
}

/** Empty database, the operator registered first, plus made-up staff. */
async function ready(people = { h2: [], v: ["V"], mm: ["MM"], member: [] }) {
	const db = empty();
	const r = await op(db, { kind: "bootstrap", name: "Operator" });
	assert.equal(r.status, 200, r.text);
	await addPeople(db, people);
	return db;
}

// ---- The migration ----

test("0007 only adds its own tables and triggers; 0001–0006 stay as they were", () => {
	const objects = (upTo) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of files.slice(0, upTo)) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	const i = files.indexOf("0007_recovery.sql");
	assert.ok(i > 0 && files[i - 1] === "0006_receipt_mail.sql" && files[i - 2] === "0005_staff_ops.sql", "0006 is the receipt e-mail");
	const before = objects(i), after = objects(i + 1);
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name) && r.type === "table").map((r) => r.name).sort(),
		["recovery_claims", "recovery_evidence", "recovery_op_steps", "recovery_operations", "recovery_signins", "recovery_state"]);
	const sqlText = readFileSync(new URL("0007_recovery.sql", MIGRATIONS), "utf8").replace(/--.*$/gm, "");
	assert.doesNotMatch(sqlText, /OR IGNORE|DROP |ALTER |INSERT /i, "adds tables and triggers only");
	assert.doesNotMatch(sqlText, /email\s+TEXT|name\s+TEXT|note|comment/i, "no address, name or free text");
});

test("kept records: operations, evidence, steps, the state row and used claims can't be changed or removed", async () => {
	const db = await ready();
	const g = await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	assert.equal(g.status, 200, g.text);
	const raises = (sql) => assert.throws(() => db.raw.exec(sql), /kept|only needs_recovery_since|used once/, sql);
	raises("DELETE FROM recovery_state");
	raises("UPDATE recovery_state SET operator_member = 'M_X000000000000000'");
	raises("UPDATE recovery_state SET initialized_at = '2020-01-01T00:00:00Z'");
	raises("UPDATE recovery_operations SET reason_code = 'compromised'");
	raises("DELETE FROM recovery_operations");
	raises("UPDATE recovery_evidence SET code = 'video_call'");
	raises("DELETE FROM recovery_evidence");
	raises("DELETE FROM recovery_op_steps");
	raises("UPDATE recovery_op_steps SET seq = 5");
	assert.throws(() => db.raw.exec("INSERT INTO recovery_state (id, initialized_at, operator_member) VALUES (2, 'x', 'y')"), /constraint/i, "one row only");
	assert.equal(await claimAddress(db, "new.addr@example.test"), "saved");
	raises("DELETE FROM recovery_claims");
	db.raw.exec("UPDATE recovery_state SET needs_recovery_since = '2026-12-16T00:00:00Z'");
	db.raw.exec("UPDATE recovery_state SET needs_recovery_since = NULL");
});

// ---- Closed unless opened ----

test("the path is open only while MEMBERS_RECOVERY_UNTIL is ahead and at most 24 hours ahead", () => {
	const now = Date.parse("2026-12-17T12:00:00Z");
	const iso = (ms) => new Date(ms).toISOString();
	assert.equal(recoveryOpen(undefined, now), false);
	assert.equal(recoveryOpen("", now), false);
	assert.equal(recoveryOpen("tomorrow", now), false);
	assert.equal(recoveryOpen("2026-12-17 13:00:00", now), false, "no zone = closed");
	assert.equal(recoveryOpen("2026-12-17T13:00:00+00:00", now), false, "only a Z time");
	assert.equal(recoveryOpen(iso(now), now), false, "the moment it ends");
	assert.equal(recoveryOpen(iso(now - 1), now), false);
	assert.equal(recoveryOpen(iso(now + 1000), now), true);
	assert.equal(recoveryOpen(iso(now + MAX_OPEN_MS), now), true);
	assert.equal(recoveryOpen(iso(now + MAX_OPEN_MS + 1000), now), false, "more than 24 hours ahead = closed");
	assert.equal(recoveryOpen("2026-12-17T13:00Z", now), true);
	assert.equal(recoveryOpen("2027-02-29T12:00Z", Date.parse("2027-02-28T20:00:00Z")), false, "not a real date (would roll over into the window)");
	assert.equal(recoveryOpen("2026-12-17T24:00:00Z", Date.parse("2026-12-17T20:00:00Z")), false, "hour 24");
	assert.equal(recoveryOpen("2028-02-29T12:00Z", Date.parse("2028-02-28T20:00:00Z")), true, "a real leap day");
});

test("closed: every route, method and the claim answer exactly like a path that isn't there, and nothing is read or written", async () => {
	const db = empty();
	const before = snapshot(db);
	const missing = await rec(db, "nothing-here");
	for (const until of [null, "", new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + MAX_OPEN_MS + 60000).toISOString()]) {
		for (const [path, method, body] of [["state", "GET"], ["op", "POST", { opId: opId(), kind: "bootstrap", name: "X" }], ["state", "DELETE"], ["op", "GET"]]) {
			const r = await rec(db, path, { until, method, body });
			assert.equal(r.status, 404, `${until} ${path} ${method}`);
			assert.equal(r.text, missing.text);
		}
		const c = await claim(db, mail("x"), { until });
		assert.equal(c.status, 404);
	}
	assert.deepEqual(snapshot(db), before);
	// No database needed to answer "closed".
	const res = await handleMembersRecovery(new Request(`${ORIGIN}/api/members/recovery/state`), {}, {});
	assert.equal(res.status, 404);
});

test("default sign-in is the recovery path's own Access app only; staff or recruiting sign-ins and the request open nothing", async () => {
	const db = empty();
	const until = soon();
	for (const headers of [{}, { "Cf-Access-Jwt-Assertion": "not-a-token" }, { "X-Test-As": mail("op") }, { Cookie: "kicks-local-as=H" }]) {
		const req = new Request(`${ORIGIN}/api/members/recovery/state`, { headers: { "Sec-Fetch-Site": "same-origin", ...headers } });
		const env = { MEMBERS_DB: db, KICKS_CURRENT_SEASON: S, MEMBERS_RECOVERY_UNTIL: until, STAFF_ACCESS_AUD: "staff-aud", RECRUIT_ACCESS_AUD: "recruit-aud", RECOVERY_ACCESS_AUD: "recovery-aud" };
		assert.equal((await handleMembersRecovery(req, env)).status, 401, JSON.stringify(headers));
	}
	// No audience of its own, or one shared with the staff or recruiting app: refused before any sign-in is read.
	for (const aud of [undefined, "", "staff-aud", "recruit-aud"]) {
		const req = new Request(`${ORIGIN}/api/members/recovery/state`, { headers: { "Sec-Fetch-Site": "same-origin" } });
		const env = { MEMBERS_DB: db, KICKS_CURRENT_SEASON: S, MEMBERS_RECOVERY_UNTIL: until, STAFF_ACCESS_AUD: "staff-aud", RECRUIT_ACCESS_AUD: "recruit-aud", RECOVERY_ACCESS_AUD: aud };
		assert.equal((await handleMembersRecovery(req, env)).status, 503, String(aud));
	}
	const src = readFileSync(new URL("../functions/api/members-recovery.js", import.meta.url), "utf8");
	assert.match(src, /accessEmail\(request, \{ \.\.\.env, ACCESS_AUD: env\?\.RECOVERY_ACCESS_AUD \}, null\)/);
	assert.match(src, /accessEmail\(request, \{ \.\.\.env, ACCESS_AUD: env\?\.RECRUIT_ACCESS_AUD \}, null\)/, "the claim: the recruiting app");
	assert.doesNotMatch(src, /ACCESS_AUD: env\?\.STAFF_ACCESS_AUD|kicks-local|example\.test|console\.|process\.env|\bfetch\s*\(/, "the staff app's audience is only compared against, never used");
	const lib = readFileSync(new URL("../src/lib/members/recovery.js", import.meta.url), "utf8");
	assert.doesNotMatch(lib, /\bfetch\s*\(|console\.|process\.env/);
});

// ---- The first registration ----

test("bootstrap: one batch — the signed-in operator as a member with H this semester, the state row, audit rows; guards left empty", async () => {
	const db = empty();
	const s0 = await rec(db, "state");
	assert.equal(s0.status, 200);
	assert.deepEqual(s0.body, { ok: true, initialized: false, current: S, email: mail("op") });
	const r = await op(db, { kind: "bootstrap", name: "Operator" });
	assert.equal(r.status, 200, r.text);
	assert.equal(r.body.result, "applied");
	const st = state(db);
	assert.equal(st.operator_member, r.body.memberId);
	assert.equal(st.needs_recovery_since, null);
	const m = st.operator_member;
	assert.equal(db.raw.prepare("SELECT created_by FROM members WHERE member_id = ?1").get(m).created_by, "setup");
	assert.deepEqual(db.raw.prepare("SELECT email FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL").all(m).map((x) => x.email), [mail("op")]);
	assert.equal(db.raw.prepare("SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2").get(m, S).status, "active");
	assert.deepEqual(db.raw.prepare("SELECT role FROM role_grants WHERE member_id = ?1 AND revoked_at IS NULL").all(m).map((x) => x.role), ["H"]);
	const row = db.raw.prepare("SELECT * FROM recovery_operations").get();
	assert.deepEqual({ kind: row.kind, operator: row.operator, target: row.target_member, reason: row.reason_code, after: row.presidents_after },
		{ kind: "bootstrap", operator: m, target: m, reason: "initial", after: 1 });
	assert.equal(count(db, "recovery_evidence"), 0);
	assert.equal(count(db, "recovery_op_steps"), 2);
	assert.deepEqual(db.raw.prepare("SELECT action FROM audit_log ORDER BY audit_id").all().map((x) => x.action), ["member.create", "role.grant.H", "recovery.bootstrap.initial"]);
	assert.equal(count(db, "op_guards"), 0);
	assert.doesNotMatch(JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all()), /@/, "no address in the audit log");
	assert.doesNotMatch(JSON.stringify(db.raw.prepare("SELECT * FROM recovery_operations").all()), /@|Operator/);
});

test("bootstrap runs once: again (any address), after every president is gone, or where an H was ever granted, it is refused", async () => {
	const db = await ready();
	const again = await op(db, { kind: "bootstrap", name: "Again" });
	assert.equal(again.status, 409);
	assert.equal(again.body.code, "initialized");
	const stranger = await op(db, { kind: "bootstrap", name: "Stranger" }, { as: mail("stranger") });
	assert.equal(stranger.status, 403, "after the first registration only the operator gets anything here");
	// Every president gone (the operator's H revoked the ordinary way, the new one locked out):
	// still no second first registration.
	assert.equal((await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 })).status, 200);
	dropOperatorH(db);
	const lock = await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	assert.equal(lock.status, 200, lock.text);
	assert.ok(state(db).needs_recovery_since);
	assert.equal((await op(db, { kind: "bootstrap", name: "Again" })).body.code, "initialized");
	assert.equal(count(db, "recovery_state"), 1);

	// A database that already had a president some other way (never initialised): refused too.
	const other = empty();
	await addPeople(other, { h: ["H"] });
	const before = snapshot(other);
	const r = await op(other, { kind: "bootstrap", name: "Late" });
	assert.equal(r.status, 409);
	assert.equal(r.body.code, "presidents_exist");
	assert.deepEqual(snapshot(other), before);
	// Revoked H counts too: "an H was ever granted".
	other.raw.exec("UPDATE role_grants SET revoked_at = 'x', revoked_by = 'setup' WHERE role = 'H'");
	assert.equal((await op(other, { kind: "bootstrap", name: "Late" })).body.code, "presidents_exist");
	// Before the first registration nothing else runs.
	const fresh = empty();
	await addPeople(fresh, { v: ["V"] });
	assert.equal((await op(fresh, { kind: "grant_h", memberId: idOf("v"), reason: "unreachable", evidence: EV1 })).body.code, "not_initialized");
	assert.equal((await op(fresh, { kind: "resume" })).body.code, "not_initialized");
});

test("two first registrations racing: one runs, the other writes nothing", async () => {
	const db = empty();
	const operator = await loadOperator(db, mail("op"));
	const plans = [];
	for (const [who, name] of [["op", "One"], ["op2", "Two"]]) {
		const { op: o } = parseRecovery({ opId: opId(), kind: "bootstrap", name }, S);
		const plan = await planRecovery(db, o, { operator, email: mail(who), current: S });
		assert.ok(!plan.refuse);
		plans.push(buildRecoveryBatch(o, plan, { current: S, hash: await requestHash({ kind: "bootstrap", name }) }).list);
	}
	await db.run(plans[0]);
	const after = snapshot(db);
	await assert.rejects(db.run(plans[1]), /constraint/i);
	assert.deepEqual(snapshot(db), after);
	assert.equal(count(db, "role_grants", "role = 'H'"), 1);
	// Through runRecovery: the second planned before the first ran is answered "stale".
	const db2 = empty();
	db2.beforeBatch = async () => { await runRecovery(db2, { opId: opId(), kind: "bootstrap", name: "First" }, { operator: await loadOperator(db2, mail("a")), email: mail("a"), current: S }); };
	const late = await runRecovery(db2, { opId: opId(), kind: "bootstrap", name: "Second" }, { operator: await loadOperator(db2, mail("b")), email: mail("b"), current: S });
	assert.equal(late.status, "stale");
	assert.equal(count(db2, "members"), 1);
});

// ---- Only the operator ----

test("after setup only the operator, with that exact live address, gets anything; presidents, the vice president and others are refused", async () => {
	const db = await ready({ h2: ["H"], v: ["V"], member: [] });
	for (const k of ["h2", "v", "member", "nobody"]) {
		const before = snapshot(db);
		assert.equal((await rec(db, "state", { as: mail(k) })).status, 403, k);
		const r = await op(db, { kind: "grant_h", memberId: idOf("member"), reason: "unreachable", evidence: EV1 }, { as: mail(k) });
		assert.equal(r.status, 403, k);
		assert.deepEqual(snapshot(db), before);
	}
	const s = await rec(db, "state");
	assert.equal(s.status, 200);
	assert.equal(s.body.initialized, true);
	assert.equal(s.body.presidents, 2);
	assert.ok(s.body.people.some((p) => p.memberId === idOf("v") && p.roles.includes("V")));
	// The operator's address removed: nobody gets in any more.
	db.raw.exec(`UPDATE member_emails SET removed_at = 'x', removed_by = 'setup' WHERE member_id = '${operatorId(db)}'`);
	assert.equal((await rec(db, "state")).status, 403);
});

// ---- Giving and taking H ----

test("grant_h: an existing active member with an address gets H and nothing else; never the operator, inactive, no address or a new member", async () => {
	const db = await ready({ h2: [], v: ["V"], gone: [], noaddr: [] });
	await db.run(setTerm({ memberId: idOf("gone"), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: wid() }));
	db.raw.exec(`UPDATE member_emails SET removed_at = 'x', removed_by = 'setup' WHERE member_id = '${idOf("noaddr")}'`);
	await db.run(assign({ memberId: idOf("v"), season: S, kind: "contact", scope: "club", by: "setup", at: AT, writeId: wid() }));
	const before = snapshot(db);
	const refused = [
		[{ memberId: operatorId(db) }, 422, "self"],
		[{ memberId: idOf("gone") }, 409, "inactive"],
		[{ memberId: idOf("noaddr") }, 409, "no_email"],
		[{ memberId: "M_NOBODY0000000000" }, 404, "not_found"],
		[{ memberId: idOf("h2"), evidence: [] }, 400, "bad_request"],
		[{ memberId: idOf("h2"), reason: "because" }, 400, "bad_request"],
		[{ memberId: idOf("h2"), reason: "initial" }, 400, "bad_request"],
		[{ memberId: idOf("h2"), evidence: ["in_person", "in_person"] }, 400, "bad_request"],
		[{ memberId: idOf("h2"), evidence: ["selfie"] }, 400, "bad_request"],
		[{ memberId: idOf("h2"), season: "FA27" }, 400, "bad_request"],
		[{ memberId: idOf("h2"), roles: ["H", "V"] }, 400, "bad_request"],
		[{ memberId: idOf("h2"), note: "free text" }, 400, "bad_request"],
	];
	for (const [extra, status, code] of refused) {
		const r = await op(db, { kind: "grant_h", reason: "unreachable", evidence: EV1, ...extra });
		assert.equal(r.status, status, JSON.stringify(extra));
		assert.equal(r.body.code, code);
	}
	assert.deepEqual(snapshot(db), before);
	const vRoles = liveRoles(db, "v");
	const g = await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "no_successor", evidence: ["staff_confirm", "in_person"] });
	assert.equal(g.status, 200, g.text);
	assert.deepEqual(liveRoles(db, "v"), [...vRoles, "H"].sort());
	assert.equal(count(db, "assignments", "member_id = ?1 AND revoked_at IS NULL", idOf("v")), 1, "tasks unchanged");
	const row = db.raw.prepare("SELECT * FROM recovery_operations WHERE kind = 'grant_h'").get();
	assert.equal(row.operator, operatorId(db));
	assert.equal(row.target_member, idOf("v"));
	assert.equal(row.reason_code, "no_successor");
	assert.equal(row.presidents_after, 2);
	assert.deepEqual(db.raw.prepare("SELECT code FROM recovery_evidence WHERE op_id = ?1 ORDER BY code").all(row.op_id).map((x) => x.code), ["in_person", "staff_confirm"]);
	assert.equal(count(db, "members"), Object.keys(before.members).length, "no member created");
	assert.equal((await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "unreachable", evidence: EV1 })).body.code, "already");
	// The operator can't give themselves H even after losing it.
	dropOperatorH(db);
	assert.equal((await op(db, { kind: "grant_h", memberId: operatorId(db), reason: "unreachable", evidence: EV1 })).body.code, "self");
});

test("revoke_h keeps the last usable president; lockout may take it and then recovery is needed until resume", async () => {
	const db = await ready({ h2: [], v: ["V"], mm: ["MM"] });
	const me = operatorId(db);
	// Never on the operator's own H, by either path (it could otherwise lock everyone out).
	for (const kind of ["revoke_h", "lockout"]) {
		const r = await op(db, { kind, memberId: me, reason: "compromised", evidence: EV1 });
		assert.equal(r.status, 422, kind);
		assert.equal(r.body.code, "self");
	}
	assert.equal((await op(db, { kind: "revoke_h", memberId: idOf("v"), reason: "unreachable", evidence: EV1 })).body.code, "not_held");
	assert.equal((await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 })).status, 200);
	assert.equal((await op(db, { kind: "grant_h", memberId: idOf("mm"), reason: "unreachable", evidence: EV1 })).status, 200);
	const two = await op(db, { kind: "revoke_h", memberId: idOf("mm"), reason: "no_successor", evidence: EV1 });
	assert.equal(two.status, 200, two.text);
	assert.deepEqual(liveRoles(db, "mm"), ["MM"]);
	dropOperatorH(db);
	const last = await op(db, { kind: "revoke_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	assert.equal(last.status, 409);
	assert.equal(last.body.code, "last_president");
	assert.deepEqual(liveRoles(db, "h2"), ["H"]);
	assert.equal(state(db).needs_recovery_since, null);
	assert.equal((await staff(db, "me", mail("h2"))).status, 200);

	// Lockout of the only president: no president, and both admin APIs stop for everyone.
	const lock = await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: ["club_channel"] });
	assert.equal(lock.status, 200, lock.text);
	assert.deepEqual(liveRoles(db, "h2"), []);
	assert.ok(state(db).needs_recovery_since);
	assert.equal(db.raw.prepare("SELECT presidents_after FROM recovery_operations WHERE kind = 'lockout'").get().presidents_after, 0);
	for (const [k, path] of [["h2", "me"], ["v", "me"], ["mm", "staff"]]) {
		const r = await staff(db, path, mail(k));
		assert.equal(r.status, 503, k);
		assert.equal(r.body.code, "recovery_needed");
	}
	for (const k of ["v", "mm"]) {
		const r = await recruit(db, `me?season=${S}`, mail(k));
		assert.equal(r.status, 503, k);
		assert.equal(r.body.code, "recovery_needed");
	}
	// The address check grants nothing and stays as it was.
	const who = await handleWhoami(new Request(`${ORIGIN}/api/recruit/admin/whoami`, { headers: { "Sec-Fetch-Site": "same-origin" } }), {}, { signedInEmail: () => mail("v") });
	assert.equal(who.status, 200);

	// Resume needs a usable president who signed in after the lockout.
	assert.equal((await op(db, { kind: "resume" })).body.code, "no_president");
	assert.equal((await staff(db, "signin-check", mail("v"), {})).status, 403, "not a president: nothing recorded");
	assert.equal(count(db, "recovery_signins"), 0);
	assert.equal((await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 })).status, 200);
	assert.equal((await staff(db, "me", mail("v"))).body.code, "recovery_needed", "still blocked until resume");
	assert.equal((await op(db, { kind: "resume" })).body.code, "no_signin");
	const signin = await staff(db, "signin-check", mail("v"), {});
	assert.equal(signin.status, 200);
	assert.equal(signin.body.recorded, true);
	assert.equal((await staff(db, "signin-check", mail("v"), { extra: 1 })).status, 400);
	const resume = await op(db, { kind: "resume" });
	assert.equal(resume.status, 200, resume.text);
	assert.equal(resume.body.memberId, idOf("v"));
	assert.equal(state(db).needs_recovery_since, null);
	assert.equal((await staff(db, "me", mail("v"))).status, 200);
	const back = await recruit(db, `me?season=${S}`, mail("mm"));
	assert.notEqual(back.status, 503, "past the block (this test database has no recruiting season, so the page answers as usual for that)");
	assert.notEqual(back.body.code, "recovery_needed");
	assert.equal((await op(db, { kind: "resume" })).body.code, "not_needed");
	// Outside recovery a sign-in check records nothing.
	assert.equal((await staff(db, "signin-check", mail("v"), {})).body.recorded, false);
	assert.equal(count(db, "recovery_signins"), 1);
});

test("a sign-in from before the lockout doesn't count; a lockout with another president left doesn't block anything", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "unreachable", evidence: EV1 });
	const lockOne = await op(db, { kind: "lockout", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	assert.equal(lockOne.status, 200);
	assert.equal(state(db).needs_recovery_since, null, "a president is left: not blocked");
	assert.equal((await staff(db, "me", mail("h2"))).status, 200);
	// A sign-in row from before a later lockout is ignored.
	db.raw.exec(`UPDATE recovery_state SET needs_recovery_since = '2026-12-16T00:00:00Z'`);
	assert.equal(await recordSignin(db, idOf("h2"), mail("h2"), S, "2026-12-16T00:00:01Z"), true);
	assert.equal(await recordSignin(db, idOf("h2"), "not.theirs@example.test", S), false, "only with one of their own live addresses");
	db.raw.exec(`UPDATE recovery_state SET needs_recovery_since = NULL`);
	dropOperatorH(db);
	const lock = await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	assert.equal(lock.status, 200);
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	assert.equal((await op(db, { kind: "resume" })).body.code, "no_signin", "the old sign-in was before this lockout");
});

// ---- E-mail recovery ----

test("email: a claimed new address replaces every old one; roles, tasks, leads and the member id stay; two kinds of evidence", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	await db.run(assign({ memberId: idOf("h2"), season: S, kind: "contact", scope: "club", by: "setup", at: AT, writeId: wid() }));
	db.raw.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?1, 'h2.second@example.test', 'x', 'setup')").run(idOf("h2"));
	const NEW = "h2.new@example.test";
	const body = { kind: "email", memberId: idOf("h2"), newEmail: NEW, reason: "lost_email", evidence: EV2 };
	const before = snapshot(db);
	assert.equal((await op(db, body)).body.code, "no_claim", "no claim yet");
	assert.equal((await op(db, { ...body, evidence: EV1 })).status, 400, "one kind of evidence is not enough");
	assert.equal((await op(db, { ...body, memberId: operatorId(db) })).body.code, "self", "never the operator's own");
	assert.equal((await op(db, { ...body, newEmail: mail("v") })).body.code, "email_taken");
	assert.equal((await op(db, { ...body, newEmail: "not-an-address" })).status, 400);
	assert.deepEqual(snapshot(db), before);
	// The claim: signing in with the new address through the recruiting app.
	const c = await claim(db, NEW);
	assert.equal(c.status, 200);
	assert.deepEqual(c.body, { ok: true, email: NEW });
	assert.equal(db.raw.prepare("SELECT email_hash FROM recovery_claims").get().email_hash, await emailHash(NEW));
	assert.doesNotMatch(JSON.stringify(db.raw.prepare("SELECT * FROM recovery_claims").all()), /@/, "only the hash is kept");
	assert.equal((await claim(db, NEW, { body: { email: "other@example.test" } })).status, 400, "the address comes from the sign-in only");
	const rolesBefore = liveRoles(db, "h2");
	const r = await op(db, { ...body, newEmail: " H2.New@Example.test " });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(liveEmails(db, "h2"), [NEW]);
	assert.deepEqual(liveRoles(db, "h2"), rolesBefore);
	assert.equal(count(db, "assignments", "member_id = ?1 AND revoked_at IS NULL", idOf("h2")), 1);
	assert.equal(count(db, "member_emails", "member_id = ?1 AND removed_at IS NOT NULL", idOf("h2")), 2, "old addresses kept as history");
	assert.ok(db.raw.prepare("SELECT used_by_op FROM recovery_claims").get().used_by_op);
	assert.deepEqual(db.raw.prepare("SELECT code FROM recovery_evidence e JOIN recovery_operations o ON o.op_id = e.op_id WHERE o.kind = 'email' ORDER BY code").all().map((x) => x.code), ["club_channel", "video_call"]);
	// A used claim can't be claimed or used again.
	assert.equal((await claim(db, NEW)).status, 409);
	db.raw.exec(`UPDATE member_emails SET removed_at = 'x', removed_by = 'setup' WHERE email = '${NEW}'`);
	db.raw.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?1, 'h2.back@example.test', 'x', 'setup')").run(idOf("h2"));
	assert.equal((await op(db, body)).body.code, "no_claim");
});

test("email: a claim older than 30 minutes doesn't count; an e-mail recovery never restores revoked roles or adds H", async () => {
	const db = await ready({ h2: ["V"] });
	const NEW = "fresh@example.test";
	const old = new Date(Date.now() - (CLAIM_MINUTES + 1) * 60000).toISOString();
	assert.equal(await claimAddress(db, NEW, old), "saved");
	const body = { kind: "email", memberId: idOf("h2"), newEmail: NEW, reason: "lost_email", evidence: EV2 };
	assert.equal((await op(db, body)).body.code, "no_claim");
	assert.equal(await claimAddress(db, NEW), "saved", "an unused claim can be made again");
	db.raw.exec(`UPDATE role_grants SET revoked_at = 'x', revoked_by = 'setup' WHERE member_id = '${idOf("h2")}' AND role = 'V'`);
	const r = await op(db, body);
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(liveRoles(db, "h2"), [], "the revoked V stays revoked");
});

test("email: a role change slipped in between the look and the batch stops it; nothing is written", async () => {
	const db = await ready({ h2: ["V"] });
	const NEW = "between@example.test";
	await claimAddress(db, NEW);
	db.beforeBatch = async () => { await db.run(grantRole({ memberId: idOf("h2"), season: S, role: "MD", by: "setup", at: AT, writeId: wid() })); };
	let after;
	const orig = db.beforeBatch;
	db.beforeBatch = async () => { await orig(); after = snapshot(db); };
	const r = await op(db, { kind: "email", memberId: idOf("h2"), newEmail: NEW, reason: "lost_email", evidence: EV2 });
	assert.equal(r.status, 409);
	assert.equal(r.body.code, "stale");
	assert.deepEqual(snapshot(db), after, "nothing of the operation is left");
	assert.deepEqual(liveEmails(db, "h2"), [mail("h2")]);
});

// ---- All of it or nothing ----

test("a failing check inside the batch rolls back everything: steps, operation row, evidence, audit rows, claimed write ids", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	for (const [name, body, change] of [
		["the target changed", { kind: "grant_h", memberId: idOf("v"), reason: "unreachable", evidence: EV1 },
			() => db.run(assign({ memberId: idOf("v"), season: S, kind: "contact", scope: "club", by: "setup", at: AT, writeId: wid() }))],
		["the operator's address went", { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 },
			() => { db.raw.exec(`UPDATE member_emails SET removed_at = 'x', removed_by = 'setup' WHERE member_id = '${operatorId(db)}'`); }],
	]) {
		let after;
		db.beforeBatch = async () => { await change(); after = snapshot(db); };
		const r = await op(db, body);
		assert.equal(r.status, 409, name);
		assert.equal(r.body.code, "stale", name);
		assert.deepEqual(snapshot(db), after, name);
		db.raw.exec(`UPDATE member_emails SET removed_at = NULL, removed_by = NULL WHERE member_id = '${operatorId(db)}'`);
	}
	// A lockout racing a grant to the same person: the later one sees the change and stops.
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	let after;
	db.beforeBatch = async () => { await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 }); after = snapshot(db); };
	const r = await op(db, { kind: "revoke_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	assert.equal(r.body.code, "stale");
	assert.deepEqual(snapshot(db), after);
});

test("an operation id runs once: the same request is answered from the first run, another request with it is refused", async () => {
	const db = await ready({ h2: [] });
	const id = opId();
	const body = { opId: id, kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 };
	const one = await rec(db, "op", { body });
	assert.equal(one.body.result, "applied");
	const after = snapshot(db);
	const two = await rec(db, "op", { body });
	assert.equal(two.status, 200);
	assert.equal(two.body.result, "done_before");
	assert.deepEqual(snapshot(db), after);
	const other = await rec(db, "op", { body: { ...body, reason: "compromised" } });
	assert.equal(other.status, 409);
	assert.equal(other.body.code, "conflict");
	// An id used by a staff operation is a different table; a recovery id is never reused.
	assert.equal(count(db, "recovery_operations", "op_id = ?1", id), 1);
});

// ---- HTTP details ----

test("HTTP: request checks, the claim's own checks, and no-store answers", async () => {
	const db = await ready({ h2: [] });
	const good = { opId: opId(), kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 };
	const before = snapshot(db);
	for (const [headers, status] of [
		[{ Origin: "https://evil.example" }, 403], [{ "X-Kicks-Members-Recovery": "0" }, 403], [{ "Content-Type": "text/plain" }, 415],
		[{ "Sec-Fetch-Site": "cross-site" }, 403],
	]) assert.equal((await rec(db, "op", { body: good, headers })).status, status, JSON.stringify(headers));
	assert.equal((await rec(db, "op", { body: "not json" })).status, 400);
	assert.equal((await rec(db, "op", { body: "[]" })).status, 400);
	assert.equal((await rec(db, "op", { body: JSON.stringify({ ...good, pad: "x".repeat(5000) }) })).status, 413);
	assert.equal((await rec(db, "state", { method: "POST", body: {} })).status, 405);
	assert.equal((await rec(db, "state", { as: null })).status, 401);
	assert.deepEqual(snapshot(db), before);
	const s = await rec(db, "state");
	assert.equal(s.headers.get("Cache-Control"), "no-store");
	// The server's semester only: a request can't name another one.
	assert.equal((await rec(db, "op", { body: { ...good, opId: opId(), season: "FA27" } })).status, 400);
	// A database that can't be reached: 503, nothing else said.
	const broken = { prepare() { throw new Error("down"); } };
	const req = new Request(`${ORIGIN}/api/members/recovery/state`, { headers: { "Sec-Fetch-Site": "same-origin" } });
	const res = await handleMembersRecovery(req, { MEMBERS_DB: broken }, { signedInEmail: () => mail("op"), roleSeason: S, recoveryUntil: soon() });
	assert.equal(res.status, 503);
	// Claim: same-origin JSON with its header, signed in, empty body only.
	const bad = new Request(`${ORIGIN}/api/recruit/admin/claim`, { method: "POST", body: "{}", headers: { Origin: ORIGIN, "Content-Type": "application/json" } });
	assert.equal((await handleClaim(bad, { MEMBERS_DB: db }, { signedInEmail: () => mail("x"), recoveryUntil: soon() })).status, 403);
	assert.equal((await claim(db, null)).status, 401);
	const get = await handleClaim(new Request(`${ORIGIN}/api/recruit/admin/claim`), { MEMBERS_DB: db }, { signedInEmail: () => mail("x"), recoveryUntil: soon() });
	assert.equal(get.status, 405);
});

test("existing rights are unchanged: the vice president and every role keep what they had (authz.js untouched by this)", async () => {
	const { ACTIONS } = await import("../src/lib/members/authz.js");
	assert.deepEqual(ACTIONS["members.ops"], { roles: ["H"] });
	assert.equal(Object.keys(ACTIONS).some((a) => /recover/i.test(a)), false, "no role-based recovery action: no role opens this path");
});

// ---- Round-1 review fixes ----

test("a sign-in made with an address that was later replaced no longer counts for resume", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	dropOperatorH(db);
	await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	assert.equal((await staff(db, "signin-check", mail("v"), {})).body.recorded, true);
	assert.doesNotMatch(JSON.stringify(db.raw.prepare("SELECT * FROM recovery_signins").all()), /@/, "the address row's id, never the address");
	// That address turns out to be compromised too: replaced before resume.
	const NEW = "v.new@example.test";
	await claimAddress(db, NEW);
	assert.equal((await op(db, { kind: "email", memberId: idOf("v"), newEmail: NEW, reason: "compromised", evidence: EV2 })).status, 200);
	assert.equal((await rec(db, "state")).body.lastSignin, null);
	assert.equal((await op(db, { kind: "resume" })).body.code, "no_signin", "the old address's sign-in is worthless");
	assert.equal((await staff(db, "signin-check", NEW, {})).body.recorded, true);
	assert.equal((await op(db, { kind: "resume" })).status, 200);
});

test("two resumes of one lockout: one clears it, the other writes nothing; a sign-in that stops counting stops the resume", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	dropOperatorH(db);
	await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	await staff(db, "signin-check", mail("v"), {});
	let after;
	db.beforeBatch = async () => { assert.equal((await op(db, { kind: "resume" })).status, 200); after = snapshot(db); };
	const second = await op(db, { kind: "resume" });
	assert.equal(second.body.code, "stale");
	assert.deepEqual(snapshot(db), after);
	assert.equal(count(db, "recovery_operations", "kind = 'resume'"), 1);
	// A new lockout; the signer's address goes between the look and the batch.
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	await op(db, { kind: "lockout", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	db.raw.exec("UPDATE recovery_state SET needs_recovery_since = '2026-12-01T00:00:00Z'");
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	await staff(db, "signin-check", mail("v"), {});
	db.beforeBatch = async () => {
		db.raw.exec(`UPDATE member_emails SET removed_at = 'x', removed_by = 'setup' WHERE member_id = '${idOf("v")}'`);
		db.raw.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?1, 'v.other@example.test', 'x', 'setup')").run(idOf("v"));
		after = snapshot(db);
	};
	assert.equal((await op(db, { kind: "resume" })).body.code, "stale");
	assert.deepEqual(snapshot(db), after);
	assert.ok(state(db).needs_recovery_since);
});

test("a claim's freshness is judged by the database clock when the batch runs, and a claim dated ahead doesn't count", async () => {
	const db = await ready({ h2: ["V"] });
	const body = (e) => ({ kind: "email", memberId: idOf("h2"), newEmail: e, reason: "lost_email", evidence: EV2 });
	await claimAddress(db, "ahead@example.test", new Date(Date.now() + 10 * 60000).toISOString());
	assert.equal((await op(db, body("ahead@example.test"))).body.code, "no_claim");
	await claimAddress(db, "near@example.test", new Date(Date.now() + 30000).toISOString());
	assert.equal((await op(db, body("near@example.test"))).body.code, "no_claim", "not even 30 seconds ahead");
	await claimAddress(db, "edge@example.test");
	let after;
	db.beforeBatch = async () => {
		db.raw.prepare("UPDATE recovery_claims SET claimed_at = ?1 WHERE used_by_op IS NULL").run(new Date(Date.now() - (CLAIM_MINUTES * 60 + 5) * 1000).toISOString());
		after = snapshot(db);
	};
	assert.equal((await op(db, body("edge@example.test"))).body.code, "stale", "expired between the look and the batch");
	assert.deepEqual(snapshot(db), after);
	assert.deepEqual(liveEmails(db, "h2"), [mail("h2")]);
});

test("while recovery is needed, a staff operation let in just before the lockout writes nothing", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	const { runOp } = await import("../src/lib/members/ops.js");
	const actor = { memberId: idOf("h2") };
	let after;
	db.beforeBatch = async () => {
		db.raw.exec("UPDATE recovery_state SET needs_recovery_since = '2026-12-16T00:00:00Z'");
		after = snapshot(db);
	};
	const r = await runOp(db, { opId: opId(), kind: "register", season: S, name: "Late Person", email: "late@example.test", roles: ["CL"], tasks: [], reason: "new_staff", identityChecked: true }, { actor, actorEmail: mail("h2"), current: S });
	assert.equal(r.status, "stale", JSON.stringify(r));
	assert.deepEqual(snapshot(db), after);
});

test("only the failures that mean 'changed meanwhile' answer stale; a real database fault goes up as 503", async () => {
	const db = await ready({ h2: [] });
	db.beforeBatch = async () => {
		db.raw.exec("CREATE TRIGGER t_fault BEFORE INSERT ON recovery_evidence BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END;");
	};
	const before = snapshot(db);
	const r = await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	assert.equal(r.status, 503);
	assert.equal(r.body.code, "unavailable");
	db.raw.exec("DROP TRIGGER t_fault");
	assert.deepEqual(snapshot(db), before);
});

test("a repeated request answers with the same shape as the first", async () => {
	const db = await ready({ h2: [] });
	const body = { opId: opId(), kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 };
	const one = (await rec(db, "op", { body })).body;
	const two = (await rec(db, "op", { body })).body;
	assert.deepEqual({ ...two, result: "applied", status: "applied" }, { ...one, result: "applied", status: "applied" });
});

test("a purge (address rows deleted) is never blocked by a recovery sign-in; the sign-in goes with the address", async () => {
	const db = await ready({ h2: [], v: ["V"] });
	await op(db, { kind: "grant_h", memberId: idOf("h2"), reason: "unreachable", evidence: EV1 });
	dropOperatorH(db);
	await op(db, { kind: "lockout", memberId: idOf("h2"), reason: "compromised", evidence: EV1 });
	await op(db, { kind: "grant_h", memberId: idOf("v"), reason: "compromised", evidence: EV1 });
	assert.equal((await staff(db, "signin-check", mail("v"), {})).body.recorded, true);
	assert.equal((await op(db, { kind: "resume" })).status, 200);
	assert.equal(count(db, "recovery_signins"), 1);
	// What purgeMember and reapplyLedger do to the address rows.
	db.raw.prepare("DELETE FROM member_emails WHERE member_id = ?1").run(idOf("v"));
	assert.equal(count(db, "recovery_signins"), 0);
	assert.equal(count(db, "recovery_operations", "kind = 'resume'"), 1, "the operation record stays");
});
