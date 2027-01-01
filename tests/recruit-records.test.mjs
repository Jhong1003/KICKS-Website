// Removing an application's evaluation and contact records after the retention date
// (migrations-members/0008, deleteRecords / reapplyRecordDeletions in
// src/lib/application/intake.js, POST /api/recruit/admin/records/delete), and the
// 'app:<id>' tasks going with a deleted application. SQLite (node:sqlite) with every
// members migration through a D1 stand-in whose batch() is one transaction. Made-up
// people (<code>@example.test) and applicants only; sign-in is a test stand-in.
// Run: node --test tests/recruit-records.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment, exportDeletions, reapplyDeletions } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { loadAdminActor } from "../src/lib/application/admin.js";
import { deleteRecords, exportRecordDeletions, reapplyRecordDeletions } from "../src/lib/application/intake.js";
import { readAudit } from "../src/lib/members/audit.js";
import { createMember, grantRole, assign } from "../src/lib/members/writes.js";
import { runOp } from "../src/lib/members/ops.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const ORIGIN = "http://127.0.0.1:8798";
const AT = "2026-12-16T12:00:00Z";
const END = "2027-05-15";        // selection end
const LIMIT_DAY = "2027-11-15";  // END + 6 months: still kept
const DUE = "2027-11-16";        // the first day records may go

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	return {
		raw,
		prepare: (sql) => statement(sql),
		all: async (sql, ...p) => raw.prepare(sql).all(...p),
		first: async (sql, ...p) => raw.prepare(sql).get(...p) ?? null,
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
}

// md: player lead and evaluator; ct: Club manager with a Club contact task.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], pr: ["PR"], ct: ["CL"], member: [] };
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;
let n = 0;

const ANSWERS = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "secret.applicant@example.com", kakao_id: "kakao_secret_1",
	major: "Secret Major", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
	primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
	self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
	discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] },
};

async function setup({ path = ":memory:" } = {}) {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	const run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	for (const [k, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: `w${++n}` }));
		for (const role of roles) await run(grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: `w${++n}` }));
	}
	await run(assign({ memberId: mid("ct"), season: S, kind: "contact", scope: "player", by: "setup", at: AT, writeId: `w${++n}` }));
	return db;
}

const signIn = (req) => (req.headers.get("X-Test-As") ? mail(req.headers.get("X-Test-As")) : null);
async function call(db, as, path, body, deps = {}) {
	const method = body === undefined ? "GET" : "POST";
	const req = new Request(`${ORIGIN}/api/recruit/admin/${path}`, {
		method,
		body: method === "POST" ? JSON.stringify(body) : undefined,
		headers: { ...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json" } : {}), "Sec-Fetch-Site": "same-origin", ...(as ? { "X-Test-As": as } : {}) },
	});
	const res = await handleRecruitAdmin(req, { MEMBERS_DB: db }, { signedInEmail: signIn, roleSeason: S, ...deps });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) };
}
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
const version = (db, form) => db.raw.prepare("SELECT version FROM form_active WHERE season = ?1 AND form_code = ?2").get(S, form).version;
const idOf = (db, reference) => db.raw.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").get(reference).submission_id;
let pubKey = 0;
async function apply(db) {
	const rev = db.raw.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").get(S).rev;
	const r = await submitApplication(db, { idempotencyKey: `records-key-${String(++pubKey).padStart(14, "0")}`, season: S, form: "new_player", version: version(db, "new_player"), rev, answers: structuredClone(ANSWERS), turnstileToken: "pass" },
		{ verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return { id: idOf(db, r.body.reference), reference: r.body.reference };
}

/** An application with an evaluator task (the president's: only a president evaluates since 2026-12-22), a corrected evaluation (with evidence and a note), contacts and a final accept. */
async function evaluated(db) {
	const a = await apply(db);
	assert.equal((await call(db, "h", "evaluator", { season: S, id: a.id, memberId: mid("h"), on: true })).status, 200);
	const save = await call(db, "h", "evaluation", { season: S, id: a.id, track: "player", kind: "player_interview",
		scores: { PI01: { score: 4, evidence: "Secret evidence text." } }, overall: "Secret overall note.", submit: false, rev: null });
	assert.equal(save.status, 200, save.text);
	const evaluationId = save.body.id;
	const fix = await call(db, "h", "evaluation/correct", { season: S, evaluationId, scores: { PI01: { score: 3, evidence: "Secret fixed evidence." } }, overall: "Secret fixed note.", reason: "Secret correction reason.", rev: 1 });
	assert.equal(fix.status, 200, fix.text);
	assert.equal((await call(db, "h", "contact", { season: S, id: a.id, track: "player", kind: "interview", status: "contacted" })).status, 200);
	assert.equal((await call(db, "h", "selection", { season: S, id: a.id, track: "player", kind: "final", value: "accept", seen: 0 })).status, 200);
	db.raw.prepare("INSERT INTO assignments (member_id, season, kind, scope, assigned_at, assigned_by, write_id) VALUES (?1, ?2, 'contact', ?3, ?4, 'setup', ?5)")
		.run(mid("ct"), S, `app:${a.id}`, AT, `w${++n}`);
	return { ...a, evaluationId };
}
const recordsOf = (db, id) => ({
	evaluations: count(db, "evaluations", `submission_id = '${id}'`),
	scores: count(db, "evaluation_scores", `evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = '${id}')`),
	corrections: count(db, "evaluation_corrections", `evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = '${id}')`),
	contacts: count(db, "contact_log", `submission_id = '${id}'`),
	tasks: count(db, "assignments", `scope = 'app:${id}'`),
});
const NONE = { evaluations: 0, scores: 0, corrections: 0, contacts: 0, tasks: 0 };
// One evaluation keeps a row per item (6 for a player interview).
const FULL = { evaluations: 1, scores: 6, corrections: 1, contacts: 1, tasks: 2 };
const at = (today) => ({ today });
const randomOpId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---- Migration ----

test("0008 adds only its own objects; 0001–0007 stay as they were", () => {
	const objects = (list) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of list) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	const upTo = files.indexOf("0008_record_deletions.sql") + 1;
	assert.ok(upTo > 0);
	const before = objects(files.slice(0, upTo - 1)), after = objects(files.slice(0, upTo));
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), [
		"record_deletions", "record_deletions_kept", "record_deletions_no_contact", "record_deletions_no_evaluation",
		"record_deletions_no_evaluator", "record_deletions_not_removed",
	]);
});

// ---- Removing records ----

test("records: the president only, only after selection end + 6 months; everything with free text goes, the application and its selection records stay", async () => {
	const db = await setup();
	const a = await evaluated(db), other = await evaluated(db);
	assert.deepEqual(recordsOf(db, a.id), FULL);
	const del = (as, today, id = a.id) => call(db, as, "records/delete", { season: S, id }, at(today));
	for (const as of ["v", "md", "pr", "ct", "member"]) assert.equal((await del(as, DUE)).status, 403, as);
	assert.equal((await del(null, DUE)).status, 401);
	assert.equal((await del("h", DUE)).body.code, "no_end_date");
	assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"))).status, 200);
	assert.equal((await del("h", LIMIT_DAY)).body.code, "not_due", "the limit day itself is still inside");
	assert.equal((await del("h", DUE, "f".repeat(32))).status, 404);
	assert.equal((await del("h", DUE, "not-an-id")).status, 400);
	assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id, extra: 1 }, at(DUE))).status, 400, "unknown body keys refused");
	assert.deepEqual(recordsOf(db, a.id), FULL, "refusals removed nothing");

	const done = await del("h", DUE);
	assert.equal(done.status, 200, done.text);
	assert.equal(done.body.result, "deleted");
	assert.deepEqual(recordsOf(db, a.id), NONE);
	assert.deepEqual(recordsOf(db, other.id), FULL, "another application untouched");
	assert.equal(count(db, "submissions", `submission_id = '${a.id}'`), 1, "the accepted application stays");
	assert.equal(count(db, "selection_records", `submission_id = '${a.id}' AND kind = 'final' AND value = 'accept'`), 1, "the final decision stays");
	assert.equal(count(db, "assignments", `member_id = '${mid("ct")}' AND scope = 'player' AND revoked_at IS NULL`), 1, "track tasks stay");
	const kept = db.raw.prepare("SELECT submission_id, done_at, done_by FROM record_deletions").all();
	assert.deepEqual(kept.map((r) => [r.submission_id, r.done_by]), [[a.id, mid("h")]]);
	const rows = db.raw.prepare("SELECT actor, action, target_type, target_id FROM audit_log WHERE action LIKE 'applications.records.%'").all().map((r) => ({ ...r }));
	assert.deepEqual(rows, [{ actor: mid("h"), action: "applications.records.delete", target_type: "application", target_id: a.id }]);
	const dump = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all()) + JSON.stringify(kept);
	for (const secret of ["Secret", "테스트지원", "example.com"]) assert.ok(!dump.includes(secret), `no ${secret} in the audit log or the kept list`);

	const again = await del("h", DUE);
	assert.equal(again.body.result, "no_change");
	assert.equal(count(db, "audit_log", "action = 'applications.records.delete'"), 1, "nothing written twice");
	assert.throws(() => db.raw.exec("DELETE FROM record_deletions"), /kept as they were/);
	assert.throws(() => db.raw.exec("UPDATE record_deletions SET done_by = 'x'"), /kept as they were/);

	const list = await call(db, "h", "retention?season=SP27", undefined, at(DUE));
	assert.deepEqual(list.body.records.map((r) => r.reference), [other.reference], "gone from the retention list");
	assert.equal(list.body.records[0].id, other.id);
});

test("records: nothing comes back — no new evaluation, contact or evaluator / contact task; selection answers still go in", async () => {
	const db = await setup();
	const a = await evaluated(db);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE))).body.result, "deleted");
	assert.equal((await call(db, "h", "evaluator", { season: S, id: a.id, memberId: mid("pr"), on: true })).body.code, "records_deleted");
	assert.equal((await call(db, "h", "contact", { season: S, id: a.id, track: "player", kind: "result", status: "contacted" })).body.code, "records_deleted");
	assert.equal((await call(db, "h", "evaluation", { season: S, id: a.id, track: "player", kind: "player_interview", scores: {}, overall: null, submit: false, rev: null })).status, 403, "the evaluator task is gone");
	assert.throws(() => db.raw.prepare("INSERT INTO contact_log (submission_id, kind, status, at, by, write_id) VALUES (?1, 'result', 'contacted', ?2, 'x', 'w-direct-1')").run(a.id, AT), /records_deleted/);
	assert.throws(() => db.raw.prepare(`INSERT INTO evaluations (evaluation_id, submission_id, track, kind, evaluator, criteria_version, created_at, updated_at)
		VALUES (?1, ?2, 'player', 'player_interview', ?3, 'v', ?4, ?4)`).run("e".repeat(32), a.id, mid("md"), AT), /records_deleted/);
	for (const kind of ["evaluator", "contact"]) {
		assert.throws(() => db.raw.prepare("INSERT INTO assignments (member_id, season, kind, scope, assigned_at, assigned_by) VALUES (?1, ?2, ?3, ?4, ?5, 'x')")
			.run(mid("pr"), S, kind, `app:${a.id}`, AT), /records_deleted/, kind);
	}
	assert.equal((await call(db, "h", "selection", { season: S, id: a.id, track: "player", kind: "response", value: "accepted", seen: count(db, "selection_records") === 0 ? 0 : db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records WHERE submission_id = ?1 AND track = 'player'").get(a.id).m })).status, 200, "selection records are not evaluation / contact records");
	assert.deepEqual(recordsOf(db, a.id), NONE);
});

test("records: checked again inside the batch — a president who lost H, recovery needed, or a failure part-way removes nothing", async () => {
	const db = await setup();
	const a = await evaluated(db);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	const before = recordsOf(db, a.id);
	const ctx = { roleSeason: S, season: S, submissionId: a.id, today: DUE, actorEmail: mail("h") };

	// Looked up as president, then H taken back before the write.
	const actor = await loadAdminActor(db, mail("h"), S);
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?1, revoked_by = 'test' WHERE member_id = ?2 AND role = 'H'").run(AT, mid("h"));
	assert.equal((await deleteRecords(db, { ...ctx, actor })).status, "stale");
	assert.deepEqual(recordsOf(db, a.id), before);
	db.raw.prepare("UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE member_id = ?1 AND role = 'H'").run(mid("h"));

	// Recovery needed after the route's own check.
	db.raw.prepare("INSERT INTO members (member_id, display_name, created_at, created_by, write_id) VALUES ('M_OPERATOR00000000', 'Op', ?1, 'setup', 'w-op')").run(AT);
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?1, 'M_OPERATOR00000000', ?1)").run(AT);
	assert.equal((await deleteRecords(db, { ...ctx, actor })).status, "stale");
	assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE))).body.code, "recovery_needed");
	assert.deepEqual(recordsOf(db, a.id), before);
	db.raw.exec("UPDATE recovery_state SET needs_recovery_since = NULL");

	// A failure in the middle of the batch: everything rolls back.
	db.raw.exec("CREATE TEMP TRIGGER fail_contacts BEFORE DELETE ON contact_log BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
	await assert.rejects(deleteRecords(db, { ...ctx, actor }), /test failure/);
	assert.deepEqual(recordsOf(db, a.id), before);
	assert.equal(count(db, "record_deletions"), 0);
	assert.equal(count(db, "audit_log", "action LIKE 'applications.records.%'"), 0);
	assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE))).status, 503, "an unexpected failure is unavailable, not success");
	db.raw.exec("DROP TRIGGER fail_contacts");
	assert.equal((await deleteRecords(db, { ...ctx, actor })).status, "deleted");
	assert.deepEqual(recordsOf(db, a.id), NONE);
});

test("audit: the vice president's view never includes record removals; rows carry ids and codes only", async () => {
	const db = await setup();
	const a = await evaluated(db);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE));
	const v = await readAudit(db, { email: mail("v"), season: S, limit: 500 });
	assert.equal(v.scope, "manager");
	assert.ok(!v.rows.some((r) => r.action.startsWith("applications.records.")));
	const h = await readAudit(db, { email: mail("h"), season: S, limit: 500 });
	assert.ok(h.rows.some((r) => r.action === "applications.records.delete" && r.target_id === a.id));
	const md = await readAudit(db, { email: mail("md"), season: S, limit: 500 });
	assert.equal(md.allow, false);
});

// ---- Whole application deletion ----

test("deleting an application also removes its 'app:<id>' tasks, live or taken back; other tasks stay", async () => {
	const db = await setup();
	const a = await evaluated(db), b = await evaluated(db);
	await call(db, "h", "evaluator", { season: S, id: a.id, memberId: mid("h"), on: false });
	assert.equal(count(db, "assignments", `scope = 'app:${a.id}' AND revoked_at IS NOT NULL`), 1, "a taken-back task row exists");
	db.raw.prepare("INSERT INTO assignments (member_id, season, kind, scope, assigned_at, assigned_by) VALUES (?1, ?2, 'withdrawal', ?3, ?4, 'setup')").run(mid("pr"), S, `app:${a.id}`, AT);
	assert.equal((await call(db, "h", "delete", { season: S, id: a.id })).body.result, "deleted");
	assert.equal(count(db, "assignments", `scope = 'app:${a.id}'`), 0);
	assert.equal(recordsOf(db, b.id).tasks, 2, "another application's tasks stay");
	assert.equal(count(db, "assignments", "scope = 'player'"), 1);
});

// ---- After a restore ----

test("restore: kept removals and deletions applied again — records, tasks and the deleted application stay gone; original when / who kept", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-records-"));
	try {
		const live = join(dir, "live.sqlite"), backup = join(dir, "backup.sqlite");
		const db = await setup({ path: live });
		const a = await evaluated(db), gone = await evaluated(db), kept = await evaluated(db);
		await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, backup);
		assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE))).body.result, "deleted");
		assert.equal((await call(db, "h", "delete", { season: S, id: gone.id })).body.result, "deleted");
		const original = db.raw.prepare("SELECT done_at, done_by FROM record_deletions WHERE submission_id = ?1").get(a.id);

		const restored = wrap(new DatabaseSync(backup));
		restored.raw.exec("PRAGMA foreign_keys = ON");
		assert.deepEqual(recordsOf(restored, a.id), FULL, "the older copy has them back");
		const list = await exportRecordDeletions(db);
		assert.deepEqual(list, [{ submissionId: a.id, doneAt: original.done_at, doneBy: original.done_by }]);
		await reapplyDeletions(restored, await exportDeletions(db));
		const r = await reapplyRecordDeletions(restored, [...list, { submissionId: gone.id, doneAt: AT, doneBy: mid("h") }], { by: mid("h") });
		assert.deepEqual(r, { applied: 1, skipped: 1 }, "a deleted application is skipped");
		assert.deepEqual(recordsOf(restored, a.id), NONE);
		assert.deepEqual(recordsOf(restored, gone.id), NONE, "the deleted application's tasks are gone too");
		assert.equal(count(restored, "submissions", `submission_id = '${gone.id}'`), 0);
		assert.deepEqual(recordsOf(restored, kept.id), FULL, "untouched");
		const again = restored.raw.prepare("SELECT done_at, done_by FROM record_deletions WHERE submission_id = ?1").get(a.id);
		assert.deepEqual({ ...again }, { ...original }, "the original when and who");
		assert.equal(count(restored, "audit_log", "action = 'applications.records.reapply'"), 1);
		assert.deepEqual(await reapplyRecordDeletions(restored, list, { by: mid("h") }), { applied: 0, skipped: 1 }, "running it twice changes nothing");
		await assert.rejects(reapplyRecordDeletions(restored, [{ submissionId: "bad" }], { by: mid("h") }), /bad record deletion entry/);
		restored.raw.close();
		db.raw.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("records: a request signed in with an address the president no longer has removes nothing", async () => {
	const db = await setup();
	const a = await evaluated(db);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	const actor = await loadAdminActor(db, mail("h"), S);
	// Recovery-style change: same member, H kept, the old address removed and a new one live.
	db.raw.prepare("UPDATE member_emails SET removed_at = ?1, removed_by = 'test' WHERE member_id = ?2").run(AT, mid("h"));
	db.raw.prepare("INSERT INTO member_emails (email, member_id, added_at, added_by, write_id) VALUES ('h.new@example.test', ?1, ?2, 'test', 'w-new-address')").run(mid("h"), AT);
	const r = await deleteRecords(db, { actor, actorEmail: mail("h"), roleSeason: S, season: S, submissionId: a.id, today: DUE });
	assert.equal(r.status, "stale");
	assert.deepEqual(recordsOf(db, a.id), FULL);
	assert.equal((await deleteRecords(db, { actor, roleSeason: S, season: S, submissionId: a.id, today: DUE })).status, "invalid", "no address, no removal");
	assert.equal((await deleteRecords(db, { actor, actorEmail: "h.new@example.test", roleSeason: S, season: S, submissionId: a.id, today: DUE })).status, "deleted");
});

test("retention list: an application whose only trace is an evaluator or contact task is listed, and its tasks go", async () => {
	const db = await setup();
	const a = await apply(db);
	assert.equal((await call(db, "h", "evaluator", { season: S, id: a.id, memberId: mid("h"), on: true })).status, 200);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	const list = await call(db, "h", "retention?season=SP27", undefined, at(DUE));
	assert.deepEqual(list.body.records.map((r) => [r.reference, r.evaluations, r.contacts, r.tasks]), [[a.reference, 0, 0, 1]]);
	assert.equal((await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE))).body.result, "deleted");
	assert.equal(recordsOf(db, a.id).tasks, 0);
	assert.deepEqual((await call(db, "h", "retention?season=SP27", undefined, at(DUE))).body.records, []);
});

test("staff operations: no evaluator or contact task for an application whose records were removed; other tasks unaffected", async () => {
	const db = await setup();
	const a = await evaluated(db);
	await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	await call(db, "h", "records/delete", { season: S, id: a.id }, at(DUE));
	const actor = await loadAdminActor(db, mail("h"), S);
	const op = (tasks) => runOp(db, { opId: randomOpId(), kind: "grant", season: S, memberId: mid("pr"), roles: [], tasks, reason: "role_change" }, { actor, actorEmail: mail("h"), current: S });
	assert.equal((await op([{ kind: "contact", scope: `app:${a.id}` }])).status, "records_deleted", "contact");
	assert.equal((await op([{ kind: "evaluator", scope: `app:${a.id}` }])).status, "evaluator_president", "evaluator: only the president, refused first");
	const opH = (tasks) => runOp(db, { opId: randomOpId(), kind: "grant", season: S, memberId: mid("h"), roles: [], tasks, reason: "role_change" }, { actor, actorEmail: mail("h"), current: S });
	assert.equal((await opH([{ kind: "evaluator", scope: `app:${a.id}` }])).status, "records_deleted", "evaluator for the president");
	assert.equal((await op([{ kind: "withdrawal", scope: `app:${a.id}` }])).status, "applied", "a withdrawal task is not an evaluation or contact record");
	assert.equal(count(db, "assignments", `scope = 'app:${a.id}' AND kind IN ('evaluator', 'contact')`), 0);
	// The trigger alone (the plan's own check skipped): the batch is refused, nothing written, no retry offered.
	const before = count(db, "audit_log");
	const { buildBatch, parseOp } = await import("../src/lib/members/ops.js");
	const parsed = parseOp({ opId: randomOpId(), kind: "grant", season: S, memberId: mid("pr"), roles: [], tasks: [{ kind: "contact", scope: `app:${a.id}` }], reason: "role_change" }, S);
	assert.ok(!parsed.error);
	const { assign: assignStep } = await import("../src/lib/members/writes.js");
	const plan = { memberId: mid("pr"), at: AT, after: [], seen: null,
		steps: [assignStep({ memberId: mid("pr"), season: S, kind: "contact", scope: `app:${a.id}`, by: mid("h"), at: AT, writeId: `w-trigger-${++n}` })] };
	const { list } = buildBatch(parsed.op, plan, { actor, actorEmail: mail("h"), current: S, hash: "0".repeat(64) });
	await assert.rejects(db.batch(list.map(([sql, params]) => db.prepare(sql).bind(...params))), /records_deleted/);
	assert.equal(count(db, "audit_log"), before);
});

test("application delete and selection end: checked again in the batch — an old address, a lost H or recovery writes nothing", async () => {
	const db = await setup();
	const { removeApplication } = await import("../src/lib/application/admin.js");
	const { setSelectionEnd } = await import("../src/lib/application/intake.js");
	const a = await evaluated(db);
	const actor = await loadAdminActor(db, mail("h"), S);
	const signedIn = { memberId: mid("h"), email: mail("h"), roleSeason: S };
	const end = (extra) => setSelectionEnd(db, { actor, actorEmail: mail("h"), roleSeason: S, season: S, date: END, today: "2027-05-20", ...extra });
	const snapshot = () => [count(db, "submissions"), count(db, "application_deletions"), count(db, "selection_periods"), count(db, "audit_log"), count(db, "write_claims"), count(db, "op_guards")];
	const before = snapshot();

	// The address was replaced (same member, H kept) after the request was let in.
	db.raw.prepare("UPDATE member_emails SET removed_at = ?1, removed_by = 'test' WHERE member_id = ?2").run(AT, mid("h"));
	db.raw.prepare("INSERT INTO member_emails (email, member_id, added_at, added_by, write_id) VALUES ('h.new@example.test', ?1, ?2, 'test', 'w-new-address-2')").run(mid("h"), AT);
	assert.equal(await removeApplication(db, S, a.id, signedIn), "stale");
	assert.equal((await end()).status, "stale");
	assert.deepEqual(snapshot(), before, "nothing written, op_guards left empty");
	assert.equal((await end({ actorEmail: undefined })).status, "invalid");

	// H taken back.
	const fresh = { ...signedIn, email: "h.new@example.test" };
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?1, revoked_by = 'test' WHERE member_id = ?2 AND role = 'H'").run(AT, mid("h"));
	assert.equal(await removeApplication(db, S, a.id, fresh), "stale");
	assert.equal((await end({ actorEmail: fresh.email })).status, "stale");
	db.raw.prepare("UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE member_id = ?1 AND role = 'H'").run(mid("h"));

	// Recovery needed.
	db.raw.prepare("INSERT INTO members (member_id, display_name, created_at, created_by, write_id) VALUES ('M_OPERATOR00000001', 'Op', ?1, 'setup', 'w-op-2')").run(AT);
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?1, 'M_OPERATOR00000001', ?1)").run(AT);
	assert.equal(await removeApplication(db, S, a.id, fresh), "stale");
	assert.equal((await end({ actorEmail: fresh.email })).status, "stale");
	assert.deepEqual(snapshot(), before);
	db.raw.exec("UPDATE recovery_state SET needs_recovery_since = NULL");

	// The current address: both go through, and op_guards is empty afterwards.
	assert.equal((await end({ actorEmail: fresh.email })).status, "saved");
	assert.equal(await removeApplication(db, S, a.id, fresh), "deleted");
	assert.equal(count(db, "op_guards"), 0);
	assert.equal(count(db, "submissions", `submission_id = '${a.id}'`), 0);
	assert.equal(count(db, "assignments", `scope = 'app:${a.id}'`), 0);
});

test("through the route: the address replaced just before the batch gives 409 stale for delete and selection end, never 503", async () => {
	const db = await setup();
	const a = await apply(db);
	// A database whose next batch first replaces the president's address (as recovery would
	// between the route's sign-in check and its write).
	const racing = { ...db, async batch(list) {
		db.raw.prepare("UPDATE member_emails SET removed_at = ?1, removed_by = 'test' WHERE member_id = ?2 AND removed_at IS NULL").run(AT, mid("h"));
		db.raw.prepare("INSERT INTO member_emails (email, member_id, added_at, added_by, write_id) VALUES (?1, ?2, ?3, 'test', ?4)").run(`h${++n}@example.test`, mid("h"), AT, `w-race-${n}`);
		return db.batch(list);
	} };
	const del = await call(racing, "h", "delete", { season: S, id: a.id });
	assert.deepEqual([del.status, del.body.code], [409, "stale"]);
	assert.equal(count(db, "submissions", `submission_id = '${a.id}'`), 1);
	// Signed in again with the current address (the stand-in reads X-Test-As as <key>@example.test).
	const current = db.raw.prepare("SELECT email FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL").get(mid("h")).email;
	const as = current.split("@")[0];
	const end = await call(racing, as, "retention/end", { season: S, date: END }, at("2027-05-20"));
	assert.deepEqual([end.status, end.body.code], [409, "stale"]);
	assert.equal(count(db, "selection_periods"), 0);
	assert.equal(count(db, "op_guards"), 0);
	const now = db.raw.prepare("SELECT email FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL").get(mid("h")).email.split("@")[0];
	assert.equal((await call(db, now, "delete", { season: S, id: a.id })).body.result, "deleted", "with the current address it goes through");
});

test("a guard refusal is 409 stale even when the condition holds again by the time it is read back", async () => {
	const db = await setup();
	const a = await apply(db);
	db.raw.prepare("INSERT INTO members (member_id, display_name, created_at, created_by, write_id) VALUES ('M_OPERATOR00000002', 'Op', ?1, 'setup', 'w-op-3')").run(AT);
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?1, 'M_OPERATOR00000002', NULL)").run(AT);
	// Recovery needed only while the batch runs, cleared again before the answer is worked out.
	const flicker = { ...db, async batch(list) {
		db.raw.exec(`UPDATE recovery_state SET needs_recovery_since = '${AT}'`);
		try { return await db.batch(list); } finally { db.raw.exec("UPDATE recovery_state SET needs_recovery_since = NULL"); }
	} };
	const del = await call(flicker, "h", "delete", { season: S, id: a.id });
	assert.deepEqual([del.status, del.body.code], [409, "stale"]);
	const end = await call(flicker, "h", "retention/end", { season: S, date: END }, at("2027-05-20"));
	assert.deepEqual([end.status, end.body.code], [409, "stale"]);
	assert.deepEqual([count(db, "submissions", `submission_id = '${a.id}'`), count(db, "selection_periods"), count(db, "op_guards")], [1, 0, 0]);
});
