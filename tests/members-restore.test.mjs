// Applying kept deletions again after a restore: src/lib/members/restore.js and the
// d1/members_restore.mjs command line. SQLite (node:sqlite) with every members migration
// through a D1 stand-in whose batch() is one transaction; SQL files are run one by one with
// exec(), without a transaction, as the worst case for `wrangler d1 execute --file`.
// Made-up people (<code>@example.test) and applicants only.
// Run: node --test tests/members-restore.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { createMember, grantRole, assign, purgeMember } from "../src/lib/members/writes.js";
import { checkLists, checkRestored, entryStatements, exportLists, reapplyLists, renderSqlFiles, renderStatement, sqlLiteral, LISTS_KIND } from "../src/lib/members/restore.js";
import { unsafeSql } from "../d1/members_restore.mjs";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const TOOL = new URL("../d1/members_restore.mjs", import.meta.url).pathname;
const REPO = new URL("..", import.meta.url).pathname;
const S = "SP27";
const ORIGIN = "http://127.0.0.1:8798";
const AT = "2026-12-16T12:00:00Z";
const END = "2027-05-15", DUE = "2027-11-16";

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
const open = (path) => { const raw = new DatabaseSync(path); raw.exec("PRAGMA foreign_keys = ON"); return wrap(raw); };

const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], pr: ["PR"], ct: ["CL"] };
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;
let n = 0;
const ids = () => { let i = 0; return () => (++i).toString(16).padStart(32, "0"); };

const ANSWERS = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "secret.applicant@example.com", kakao_id: "kakao_secret_1",
	major: "Secret Major", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
	primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
	self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
	discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] },
};

async function setup(path) {
	const db = open(path);
	for (const f of files) db.raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	const run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	for (const [k, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: `w${++n}` }));
		for (const role of roles) await run(grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: `w${++n}` }));
	}
	await run(assign({ memberId: mid("pr"), season: S, kind: "contact", scope: "player", by: "setup", at: AT, writeId: `w${++n}` }));
	return db;
}
const signIn = (req) => (req.headers.get("X-Test-As") ? mail(req.headers.get("X-Test-As")) : null);
async function call(db, as, path, body, deps = {}) {
	const req = new Request(`${ORIGIN}/api/recruit/admin/${path}`, {
		method: "POST", body: JSON.stringify(body),
		headers: { Origin: ORIGIN, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", "X-Test-As": as },
	});
	const res = await handleRecruitAdmin(req, { MEMBERS_DB: db }, { signedInEmail: signIn, roleSeason: S, ...deps });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) };
}
let key = 0;
async function apply(db) {
	const version = db.raw.prepare("SELECT version FROM form_active WHERE season = ?1 AND form_code = 'new_player'").get(S).version;
	const rev = db.raw.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").get(S).rev;
	const r = await submitApplication(db, { idempotencyKey: `restore-key-${String(++key).padStart(14, "0")}`, season: S, form: "new_player", version, rev, answers: structuredClone(ANSWERS), turnstileToken: "pass" },
		{ verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return db.raw.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").get(r.body.reference).submission_id;
}
/** An application with an evaluator task (the president's: only a president evaluates since 2026-12-22), an evaluation with free text, a correction and a contact record. */
async function evaluated(db) {
	const id = await apply(db);
	assert.equal((await call(db, "h", "evaluator", { season: S, id, memberId: mid("h"), on: true })).status, 200);
	const save = await call(db, "h", "evaluation", { season: S, id, track: "player", kind: "player_interview",
		scores: { PI01: { score: 4, evidence: "Secret evidence text." } }, overall: "Secret overall note.", submit: false, rev: null });
	assert.equal(save.status, 200, save.text);
	assert.equal((await call(db, "h", "evaluation/correct", { season: S, evaluationId: save.body.id, scores: { PI01: { score: 3, evidence: "Secret fix." } }, overall: "Secret fixed.", reason: "Secret reason.", rev: 1 })).status, 200);
	assert.equal((await call(db, "h", "contact", { season: S, id, track: "player", kind: "interview", status: "contacted" })).status, 200);
	return id;
}
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
/** The tables a restore touches, without the columns that differ by run (write ids, times of the run). */
const state = (db) => Object.fromEntries([
	["members", "SELECT member_id, display_name, purged_at IS NOT NULL AS purged FROM members ORDER BY member_id"],
	["member_emails", "SELECT member_id, email, removed_at IS NOT NULL AS removed FROM member_emails ORDER BY email_id"],
	["role_grants", "SELECT member_id, role, revoked_at IS NOT NULL AS revoked, revoke_reason FROM role_grants ORDER BY rowid"],
	["assignments", "SELECT member_id, kind, scope, revoked_at IS NOT NULL AS revoked FROM assignments ORDER BY rowid"],
	["deletion_ledger", "SELECT subject_id, reason_code, done_at, done_by FROM deletion_ledger ORDER BY subject_id"],
	["application_deletions", "SELECT submission_id FROM application_deletions ORDER BY submission_id"],
	["record_deletions", "SELECT submission_id, done_at, done_by FROM record_deletions ORDER BY submission_id"],
	["submissions", "SELECT submission_id FROM submissions ORDER BY submission_id"],
	["evaluations", "SELECT submission_id, overall FROM evaluations ORDER BY submission_id"],
	["evaluation_scores", "SELECT COUNT(*) AS n FROM evaluation_scores"],
	["evaluation_corrections", "SELECT COUNT(*) AS n FROM evaluation_corrections"],
	["contact_log", "SELECT submission_id FROM contact_log ORDER BY submission_id"],
].map(([k, sql]) => [k, db.raw.prepare(sql).all().map((r) => ({ ...r }))]));
const runFiles = (db, list) => { for (const f of list) db.raw.exec(f.sql); };

/** A live database, an older copy taken before three kinds of removal, and the lists. */
async function scenario(dir) {
	const live = join(dir, "live.sqlite"), backup = join(dir, "backup.sqlite");
	const db = await setup(live);
	const whole = await evaluated(db), records = await evaluated(db), kept = await evaluated(db);
	assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, { today: "2027-05-20" })).status, 200);
	db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	copyFileSync(live, backup);
	// After the backup: a member purged, an application deleted, one application's records removed.
	await db.batch(purgeMember({ memberId: mid("pr"), reasonCode: "request", season: S, by: mid("h"), at: "2027-11-20T10:00:00.000Z", writeId: `w${++n}` })
		.map(([sql, p]) => db.prepare(sql).bind(...p)));
	assert.equal((await call(db, "h", "delete", { season: S, id: whole })).body.result, "deleted");
	assert.equal((await call(db, "h", "records/delete", { season: S, id: records }, { today: DUE })).body.result, "deleted");
	const lists = await exportLists(db, { now: "2027-11-21T00:00:00.000Z" });
	db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	return { db, live, backup, lists, whole, records, kept };
}
const restored = (dir, backup, name) => { const p = join(dir, `${name}.sqlite`); copyFileSync(backup, p); return open(p); };

// ---- Lists ----

test("lists: exported with ids, times and codes only; anything else is refused before running", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, lists, whole, records } = await scenario(dir);
		assert.equal(lists.kind, LISTS_KIND);
		assert.deepEqual(lists.members.map((m) => [m.subject_id, m.reason_code, m.done_by]), [[mid("pr"), "request", mid("h")]]);
		assert.deepEqual(lists.applications, [whole]);
		assert.deepEqual(lists.records.map((r) => [r.submissionId, r.doneBy]), [[records, mid("h")]]);
		assert.ok(checkLists(lists).ok);
		const text = JSON.stringify(lists);
		for (const secret of ["example.test", "example.com", "Test pr", "Secret", "테스트지원"]) assert.ok(!text.includes(secret), secret);
		const bad = (change) => { const l = structuredClone(lists); change(l); return checkLists(l); };
		assert.equal(bad((l) => { l.kind = "other"; }).ok, false);
		assert.equal(bad((l) => { l.extra = 1; }).ok, false);
		assert.equal(bad((l) => { l.members[0].done_by = "'; DROP TABLE members; --"; }).ok, false, "no free text can reach the SQL");
		assert.equal(bad((l) => { l.members[0].note = "x"; }).ok, false);
		assert.equal(bad((l) => { l.members[0].reason_code = "other"; }).ok, false);
		assert.equal(bad((l) => { l.applications.push("not-an-id"); }).ok, false);
		assert.equal(bad((l) => { l.applications.push(l.applications[0]); }).ok, false, "duplicates");
		assert.equal(bad((l) => { l.records[0].doneAt = "yesterday"; }).ok, false);
		assert.equal(bad((l) => { l.records = {}; }).ok, false);
		assert.equal(bad((l) => { l.applications = [[l.applications[0]]]; }).ok, false, "an id inside an array is not an id");
		assert.equal(bad((l) => { l.members[0].subject_id = [l.members[0].subject_id]; }).ok, false);
		assert.equal(bad((l) => { l.records[0].doneAt = "2027-02-30T00:00:00Z"; }).ok, false, "a date that does not exist");
		const secretKey = bad((l) => { l["secret.person@example.com"] = 1; });
		assert.deepEqual(secretKey.problems, ["unknown keys: 1"], "a key is counted, never echoed");
		db.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SQL text: literals quoted, placeholders replaced only outside quotes, nothing else accepted", () => {
	assert.equal(sqlLiteral("it's"), "'it''s'");
	assert.equal(sqlLiteral(null), "NULL");
	assert.equal(sqlLiteral(12), "12");
	assert.throws(() => sqlLiteral("a\nb"));
	assert.throws(() => sqlLiteral(1.5));
	assert.throws(() => sqlLiteral({}));
	const p = Array.from({ length: 10 }, (_, i) => `v${i + 1}`);
	assert.equal(renderStatement({ sql: "SELECT ?1, ?10, 'a?1', \"?2\" WHERE x = 'app:' || ?2", params: p }), "SELECT 'v1', 'v10', 'a?1', \"?2\" WHERE x = 'app:' || 'v2';");
	assert.throws(() => renderStatement({ sql: "SELECT ?", params: [] }), /bare/);
	assert.throws(() => renderStatement({ sql: "SELECT ?3", params: [1] }), /no value/);
	assert.throws(() => renderStatement({ sql: "SELECT 'x", params: [] }), /unclosed/);
});

// ---- Applying ----

test("restore: applied to an older copy, as batches or as SQL files run one by one, nothing removed comes back; both end the same", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, backup, lists, whole, records, kept } = await scenario(dir);
		const before = restored(dir, backup, "untouched");
		const check = await checkRestored(before, lists);
		assert.equal(check.ok, false, "the older copy has them back");
		assert.deepEqual(check.problems.sort(), ["applicationRowsLeft", "applicationsLeft", "applicationsNotInLedger", "copyNotMarked", "memberAddressesLeft", "memberRolesLeft", "memberTasksLeft",
			"membersNotInLedger", "membersNotPurged", "recordsLeft", "recordsNotInLedger"].sort());

		const a = restored(dir, backup, "batches");
		assert.deepEqual(await reapplyLists(a, lists, { by: mid("h"), newWriteId: ids() }), { members: 1, applications: 1, records: 1 });
		assert.deepEqual((await checkRestored(a, lists)).problems, []);
		assert.deepEqual(await reapplyLists(a, lists, { by: mid("h"), newWriteId: (() => { const g = ids(); return () => `9${g().slice(1)}`; })() }), { members: 0, applications: 0, records: 0 },
			"a second run changes nothing (its write-id claims are not counted)");

		const b = restored(dir, backup, "files");
		const sql = renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: ids() });
		assert.deepEqual(sql.map((f) => f.name.split("-").slice(1, 3).join("-")), ["1-members", "2-records", "3-applications", "4-joins"]);
		runFiles(b, sql);
		assert.deepEqual((await checkRestored(b, lists)).problems, []);
		assert.deepEqual(state(b), state(a), "files and batches end the same");
		assert.deepEqual(state(b).deletion_ledger, state(db).deletion_ledger, "original reason, when and who");
		assert.deepEqual(state(b).record_deletions, state(db).record_deletions);
		assert.equal(count(b, "submissions", `submission_id = '${kept}'`), 1);
		assert.equal(count(b, "evaluations", `submission_id = '${kept}'`), 1, "another application's records stay");
		assert.equal(count(b, "submissions", `submission_id = '${records}'`), 1, "the application whose records went stays");
		for (const action of ["member.purge.reapply", "applications.records.reapply"]) assert.equal(count(b, "audit_log", `action = '${action}' AND actor = '${mid("h")}'`), 1, action);
		const text = sql.map((f) => f.sql).join("\n");
		for (const secret of ["example.test", "example.com", "Test pr", "Secret", "테스트지원"]) assert.ok(!text.includes(secret), secret);

		// Running the same files again: the write-id claims refuse the member and record files; nothing changes.
		const snap = state(b);
		for (const f of sql) { try { b.raw.exec(f.sql); } catch (e) { assert.match(e.message, /UNIQUE constraint failed: write_claims/); } }
		assert.deepEqual(state(b), snap);
		// Rendered again (new write ids) and run: nothing more changes.
		runFiles(b, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-23T00:00:00.000Z", newWriteId: (() => { const g = ids(); return () => `8${g().slice(1)}`; })() }));
		assert.deepEqual(state(b), snap);
		for (const x of [db, before, a, b]) x.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("restore: a file that stops partway is finished by rendering the lists again and running them all", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, backup, lists } = await scenario(dir);
		const c = restored(dir, backup, "partial");
		const first = renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: ids() });
		// Stop each file after its first changes: member files after the ledger row, record files after their ledger row.
		c.raw.exec("CREATE TEMP TRIGGER stop_emails BEFORE DELETE ON member_emails BEGIN SELECT RAISE(ABORT, 'stopped'); END;");
		c.raw.exec("CREATE TEMP TRIGGER stop_scores BEFORE DELETE ON evaluation_scores BEGIN SELECT RAISE(ABORT, 'stopped'); END;");
		for (const f of first) { try { c.raw.exec(f.sql); } catch (e) { assert.match(e.message, /stopped/); } }
		assert.equal(count(c, "deletion_ledger"), 1, "the member's ledger row went in");
		assert.ok(count(c, "member_emails", `member_id = '${mid("pr")}'`) > 0, "but the addresses are still there");
		assert.equal((await checkRestored(c, lists)).ok, false);
		c.raw.exec("DROP TRIGGER stop_emails; DROP TRIGGER stop_scores;");
		runFiles(c, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-23T00:00:00.000Z", newWriteId: (() => { const g = ids(); return () => `7${g().slice(1)}`; })() }));
		assert.deepEqual((await checkRestored(c, lists)).problems, []);
		assert.equal(count(c, "member_emails", `member_id = '${mid("pr")}'`), 0);
		assert.equal(count(c, "members", `member_id = '${mid("pr")}' AND purged_at IS NOT NULL AND display_name IS NULL`), 1);
		assert.equal(count(c, "role_grants", `member_id = '${mid("pr")}' AND revoked_at IS NULL`), 0);
		assert.equal(count(c, "assignments", `member_id = '${mid("pr")}' AND revoked_at IS NULL`), 0);
		for (const x of [db, c]) x.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("restore: the president's id is required; lists checked first; a member not in the older copy is still recorded", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, backup, lists } = await scenario(dir);
		const c = restored(dir, backup, "edge");
		await assert.rejects(reapplyLists(c, lists, { by: "someone", newWriteId: ids() }), /by/);
		await assert.rejects(reapplyLists(c, { ...lists, extra: 1 }, { by: mid("h"), newWriteId: ids() }), /lists/);
		assert.equal(count(c, "write_claims", "write_id LIKE '0000%'"), 0, "nothing ran");
		const later = { ...lists, members: [...lists.members, { subject_type: "member", subject_id: "M_LATER00000000000", reason_code: "expired", done_at: "2027-11-01T00:00:00Z", done_by: mid("h") }] };
		await reapplyLists(c, later, { by: mid("h"), newWriteId: ids() });
		assert.equal(count(c, "deletion_ledger", "subject_id = 'M_LATER00000000000'"), 1);
		assert.deepEqual((await checkRestored(c, later)).problems, []);
		for (const x of [db, c]) x.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

const audits = (db) => db.raw.prepare("SELECT action, target_id, COUNT(*) AS n FROM audit_log WHERE action LIKE '%reapply' GROUP BY action, target_id ORDER BY action").all().map((r) => ({ ...r }));
const fresh = (c) => () => { const g = ids(); return () => `${c}${g().slice(1)}`; };

test("restore: records removed and then the whole application deleted: records run first, so who removed them and when comes back", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const live = join(dir, "live.sqlite"), early = join(dir, "early.sqlite"), backup = join(dir, "backup.sqlite");
		const db = await setup(live);
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, early); // before the application existed
		const x = await evaluated(db);
		assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, { today: "2027-05-20" })).status, 200);
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, backup);
		// After the backup: its records removed at the retention date, then the application deleted.
		assert.equal((await call(db, "h", "records/delete", { season: S, id: x }, { today: DUE })).body.result, "deleted");
		assert.equal((await call(db, "h", "delete", { season: S, id: x })).body.result, "deleted");
		const lists = await exportLists(db, { now: "2027-11-21T00:00:00.000Z" });
		assert.deepEqual(lists.applications, [x]);
		assert.deepEqual(lists.records.map((r) => r.submissionId), [x]);
		const original = state(db).record_deletions;
		assert.equal(original.length, 1, "the live database keeps the row after the application went");

		const sql = renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: fresh("d")() });
		assert.deepEqual(sql.map((f) => f.name.split("-").slice(1, 3).join("-")), ["2-records", "3-applications", "4-joins"]);
		const b = restored(dir, backup, "files");
		runFiles(b, sql);
		assert.deepEqual(state(b).record_deletions, original, "back with the original when and who");
		assert.equal(count(b, "submissions", `submission_id = '${x}'`), 0);
		assert.equal(count(b, "evaluations", `submission_id = '${x}'`) + count(b, "contact_log", `submission_id = '${x}'`), 0);
		assert.equal(count(b, "audit_log", `action = 'applications.records.reapply' AND target_id = '${x}'`), 1);
		assert.deepEqual((await checkRestored(b, lists)).problems, []);
		const snap = state(b), auditRows = count(b, "audit_log");
		runFiles(b, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-23T00:00:00.000Z", newWriteId: fresh("e")() }));
		assert.deepEqual(state(b), snap, "run again: nothing changes");
		assert.equal(count(b, "audit_log"), auditRows, "and no second audit row");

		// Stopped after the records file, then everything rendered again and run.
		const c = restored(dir, backup, "stopped");
		runFiles(c, sql.filter((f) => f.name.includes("-records-")));
		runFiles(c, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-23T00:00:00.000Z", newWriteId: fresh("f")() }));
		assert.deepEqual(state(c), snap);
		assert.equal(count(c, "audit_log", `action = 'applications.records.reapply' AND target_id = '${x}'`), 1);

		// The old order (applications first) loses the row; the check says so.
		const o = restored(dir, backup, "old-order");
		runFiles(o, [...sql].reverse());
		assert.equal(count(o, "record_deletions"), 0);
		const old = await checkRestored(o, lists);
		assert.deepEqual(old.problems, ["recordLedgerMissing"]);
		assert.equal(old.counts.recordLedgerMissing, 1);

		// A copy from before the application existed: the row can't come back either, and the check says so.
		const e = restored(dir, early, "early");
		runFiles(e, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: fresh("g")() }));
		assert.deepEqual((await checkRestored(e, lists)).problems, ["recordLedgerMissing"]);
		for (const d of [db, b, c, o, e]) d.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});


test("restore: a file stopped after any statement, then every file rendered again and run: same end as one clean run, one audit row each", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, backup, lists } = await scenario(dir);
		const ref = restored(dir, backup, "ref");
		runFiles(ref, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: fresh("a")() }));
		const want = state(ref), wantAudits = audits(ref);
		assert.deepEqual(wantAudits.map((r) => [r.action, r.n]), [["applications.records.reapply", 1], ["member.purge.reapply", 1]]);
		const entries = entryStatements(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: fresh("b")() });
		let cases = 0;
		for (const [e, entry] of entries.entries()) {
			for (let k = 1; k < entry.statements.length; k++) {
				const c = restored(dir, backup, `cut-${e}-${k}`);
				// Files before this one ran; this one stopped after k statements.
				for (const before of entries.slice(0, e)) c.raw.exec(before.statements.map(renderStatement).join("\n"));
				c.raw.exec(entry.statements.slice(0, k).map(renderStatement).join("\n"));
				runFiles(c, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-23T00:00:00.000Z", newWriteId: fresh("c")() }));
				assert.deepEqual(state(c), want, `${entry.list} stopped after ${k}`);
				assert.deepEqual(audits(c).map((r) => [r.action, r.target_id, r.n]), wantAudits.map((r) => [r.action, r.target_id, r.n]), `${entry.list} stopped after ${k}: audits`);
				const check = await checkRestored(c, lists);
				assert.deepEqual(check.problems, [], `${entry.list} stopped after ${k}: check`);
				// And once more: still nothing new.
				runFiles(c, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-24T00:00:00.000Z", newWriteId: fresh("d")() }));
				assert.deepEqual(audits(c).map((r) => [r.action, r.target_id, r.n]), wantAudits.map((r) => [r.action, r.target_id, r.n]), "no second audit row");
				c.raw.close();
				rmSync(join(dir, `cut-${e}-${k}.sqlite`));
				cases++;
			}
		}
		assert.ok(cases >= 25, `${cases} cases`);
		for (const x of [db, ref]) x.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check: finds every kind of leftover, and a missing audit row", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	try {
		const { db, backup, lists, records } = await scenario(dir);
		const c = restored(dir, backup, "leftovers");
		runFiles(c, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: ids() }));
		assert.deepEqual((await checkRestored(c, lists)).problems, []);
		const pr = mid("pr");
		const broken = [
			["membersNotPurged", `UPDATE members SET display_name = 'Back', purged_at = NULL WHERE member_id = '${pr}'`],
			["memberReasonsLeft", `UPDATE member_terms SET reason = 'back' WHERE member_id = '${pr}'`],
			["memberRolesLeft", `UPDATE role_grants SET revoke_reason = 'back' WHERE member_id = '${pr}'`],
			["memberTasksLeft", `UPDATE assignments SET revoked_at = NULL, revoked_by = NULL WHERE member_id = '${pr}'`],
			["ledgerDiffers", `UPDATE deletion_ledger SET done_at = '2000-01-01T00:00:00Z' WHERE subject_id = '${pr}'`],
			["memberAuditMissing", `DELETE FROM audit_log WHERE action = 'member.purge.reapply'`],
			["recordAuditMissing", `DELETE FROM audit_log WHERE action = 'applications.records.reapply'`],
			// A damaged copy: the trigger that keeps record_deletions as they were is gone first.
			["recordLedgerDiffers", `DROP TRIGGER record_deletions_kept; UPDATE record_deletions SET done_by = '${mid("v")}'`],
			// Its request key back as "done" (only possible with foreign keys off: the application is gone).
			["applicationRowsLeft", `PRAGMA foreign_keys = OFF; UPDATE submission_requests SET state = 'done', payload_hash = 'x', submission_id = '${lists.applications[0]}'
				WHERE key_hash = (SELECT key_hash FROM submission_requests WHERE state = 'gone' LIMIT 1)`],
		];
		for (const [problem, sql] of broken) {
			const x = restored(dir, backup, `b-${problem}`);
			runFiles(x, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: ids() }));
			x.raw.exec(sql);
			const got = await checkRestored(x, lists);
			assert.ok(got.problems.includes(problem), `${problem}: ${got.problems}`);
			x.raw.close();
		}
		// An evaluation score left with no evaluation.
		const o = restored(dir, backup, "orphan");
		o.raw.exec("PRAGMA foreign_keys = OFF");
		o.raw.exec(`DELETE FROM evaluations WHERE submission_id = '${records}'`);
		runFiles(o, renderSqlFiles(lists, { by: mid("h"), at: "2027-11-22T00:00:00.000Z", newWriteId: ids() }));
		assert.ok((await checkRestored(o, lists)).problems.includes("orphanRows"));
		assert.equal((await checkRestored(c, lists, { season: S })).info.presidents, 1, "usable presidents this semester");
		assert.equal((await checkRestored(c, lists)).info.presidents, null, "not counted without a semester");
		assert.equal((await checkRestored(c, lists, { season: "FA99" })).info.presidents, 0, "another semester has none");
		for (const x of [db, c, o]) x.raw.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loader: only what a D1 export has; quoted text is never read as a statement", () => {
	assert.equal(unsafeSql("PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE t (x);\nINSERT INTO t VALUES ('ATTACH DATABASE ''x'' AS y; VACUUM');"), false);
	assert.equal(unsafeSql("-- ATTACH in a comment\nINSERT INTO t VALUES (1);"), false);
	assert.equal(unsafeSql("ATTACH DATABASE '/tmp/x' AS y;"), true);
	assert.equal(unsafeSql("VACUUM INTO '/tmp/x';"), true);
	assert.equal(unsafeSql("SELECT load_extension('x');"), true);
	assert.equal(unsafeSql("PRAGMA writable_schema = 1;"), true);
	assert.equal(unsafeSql("INSERT INTO t VALUES ('open"), true, "an unclosed quote");
	assert.equal(unsafeSql("/* ATTACH */ INSERT INTO t VALUES (1);"), false);
	assert.equal(unsafeSql("PRAGMA 'writable_schema' = 1;"), true, "a quoted pragma name");
	assert.equal(unsafeSql("PRAGMA [writable_schema] = 1;"), true);
	assert.equal(unsafeSql("PRAGMA main.writable_schema = 1;"), true);
	assert.equal(unsafeSql("PRAGMA/**/writable_schema = 1;"), true, "a comment is a space");
	assert.equal(unsafeSql("CREATE TABLE [t] (x); PRAGMA foreign_keys = ON;"), false);
});

// ---- Command line ----

test("command line: writes outside the repository only, never over a file; rehearse and check print counts only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-restore-"));
	const tool = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
	try {
		const { db, live, backup } = await scenario(dir);
		db.raw.close();
		const inRepo = tool("export", live, join(REPO, "d1", "out", "lists.json"));
		assert.equal(inRepo.status, 1);
		assert.match(inRepo.stderr, /outside the repository/);
		assert.equal(existsSync(join(REPO, "d1", "out", "lists.json")), false);

		const listsPath = join(dir, "lists.json");
		const ex = tool("export", live, listsPath);
		assert.equal(ex.status, 0, ex.stderr);
		assert.match(ex.stdout, /members 1, applications 1, records 1/);
		assert.equal(tool("export", live, listsPath).status, 1, "never over an existing file");

		assert.equal(tool("sql", listsPath, join(dir, "sql")).status, 1, "--by is required");
		const sq = tool("sql", listsPath, join(dir, "sql"), "--by", mid("h"));
		assert.equal(sq.status, 0, sq.stderr);
		assert.deepEqual(readdirSync(join(dir, "sql")).length, 4);
		assert.equal(statSync(join(dir, "sql")).mode & 0o777, 0o700, "a folder only its owner can read");
		assert.equal(tool("sql", listsPath, join(dir, "sql"), "--by", mid("h")).status, 1, "never into a folder that exists");
		mkdirSync(join(dir, "empty"));
		assert.equal(tool("sql", listsPath, join(dir, "empty"), "--by", mid("h")).status, 1, "not even an empty one");

		const before = tool("check", backup, listsPath);
		assert.equal(before.status, 2);
		assert.match(before.stdout, /NOT CLEAN/);
		const reh = tool("rehearse", backup, listsPath, "--by", mid("h"));
		assert.equal(reh.status, 0, reh.stdout + reh.stderr);
		assert.match(reh.stdout, /Second run: 0 rows changed/);
		assert.match(reh.stdout, /Nothing on the lists is back/);
		assert.match(reh.stdout, /Usable presidents: not counted/);
		const rehS = tool("rehearse", backup, listsPath, "--by", mid("h"), "--season", S);
		assert.match(rehS.stdout, /Usable presidents this semester: 1/);
		const gone = tool("check", join(dir, "secret-person-name.sql"), listsPath);
		assert.equal(gone.status, 1);
		assert.doesNotMatch(gone.stderr, /secret-person-name/, "paths are not echoed");
		assert.equal(tool("check", backup, listsPath).status, 2, "rehearse never changes the file it read");
		// A rehearsal whose check fails exits non-zero: the live copy already has this member's
		// ledger row, with another time than this list says.
		const off = JSON.parse(readFileSync(listsPath, "utf8"));
		off.members[0].done_at = "2027-11-01T00:00:00.000Z";
		writeFileSync(join(dir, "off.json"), JSON.stringify(off));
		const bad = tool("rehearse", live, join(dir, "off.json"), "--by", mid("h"));
		assert.equal(bad.status, 2, bad.stdout);
		assert.match(bad.stdout, /NOT CLEAN: ledgerDiffers/);
		// An export with an ATTACH is not loaded.
		writeFileSync(join(dir, "evil.sql"), `ATTACH DATABASE '${join(dir, "x.sqlite")}' AS y;`);
		const evil = tool("check", join(dir, "evil.sql"), listsPath);
		assert.equal(evil.status, 1);
		assert.match(evil.stderr, /not loaded/);
		assert.equal(existsSync(join(dir, "x.sqlite")), false);

		// A .sql export loads too (the same database dumped as SQL).
		const dump = join(dir, "after.sql");
		const after = join(dir, "after.sqlite");
		copyFileSync(backup, after);
		const fixed = open(after);
		for (const f of readdirSync(join(dir, "sql")).sort()) fixed.raw.exec(readFileSync(join(dir, "sql", f), "utf8"));
		const tables = fixed.raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
		const lines = ["PRAGMA defer_foreign_keys=TRUE;"];
		for (const t of tables.filter((x) => x.type === "table")) {
			lines.push(`${t.sql};`);
			for (const row of fixed.raw.prepare(`SELECT * FROM "${t.name}"`).all()) {
				lines.push(`INSERT INTO "${t.name}" VALUES (${Object.values(row).map((v) => (v === null ? "NULL" : typeof v === "string" ? `'${v.replaceAll("'", "''")}'` : String(v))).join(", ")});`);
			}
		}
		for (const t of tables.filter((x) => x.type !== "table")) lines.push(`${t.sql};`);
		writeFileSync(dump, lines.join("\n"));
		fixed.raw.close();
		const ok = tool("check", dump, listsPath);
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		for (const out of [ex, sq, before, reh, ok]) {
			for (const secret of ["example.test", "example.com", "Test pr", "Secret", "테스트지원"]) assert.ok(!(out.stdout + out.stderr).includes(secret), secret);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the tool runs nothing else: no wrangler, no network, no Cloudflare variables", () => {
	const text = readFileSync(TOOL, "utf8") + readFileSync(new URL("../src/lib/members/restore.js", import.meta.url), "utf8");
	assert.doesNotMatch(text, /child_process|\bfetch\s*\(|wrangler\s+d1\s+execute\s+--remote|process\.env|CLOUDFLARE_/);
});
