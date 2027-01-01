// Deleting applications from the retention list (migrations-members/0012, setActivityEnd /
// retentionDelete in src/lib/application/intake.js, POST /api/recruit/admin/retention/
// activity-end and retention/delete): not accepted or withdrawn after selection end + 6
// months, accepted after the semester's activity end + 12 months; the president only, two
// taps on the page, the date checked again inside the deleting batch. SQLite (node:sqlite) with every
// members migration through a D1 stand-in whose batch() is one transaction. Made-up
// people (<code>@example.test) and applicants only; sign-in is a test stand-in.
// Run: node --test tests/recruit-retention.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { loadAdminActor } from "../src/lib/application/admin.js";
import { retentionDelete } from "../src/lib/application/intake.js";
import { createMember, grantRole, assign } from "../src/lib/members/writes.js";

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
	const r = await submitApplication(db, { idempotencyKey: `retain-key--${String(++pubKey).padStart(14, "0")}`, season: S, form: "new_player", version: version(db, "new_player"), rev, answers: structuredClone(ANSWERS), turnstileToken: "pass" },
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

const ACT = "2027-08-15";          // activity end
const ACT_LIMIT = "2028-08-15";    // ACT + 12 months: still kept
const ACT_DUE = "2028-08-16";

async function rejected(db) {
	const a = await apply(db);
	assert.equal((await call(db, "h", "selection", { season: S, id: a.id, track: "player", kind: "final", value: "reject", seen: 0 })).status, 200);
	return a;
}
const live = (db, id) => count(db, "submissions", `submission_id = '${id}'`);
const del = (db, as, id, today) => call(db, as, "retention/delete", { season: S, id }, at(today));
const list = async (db, today) => (await call(db, "h", "retention?season=SP27", undefined, at(today))).body;

test("0012 adds only its own objects; earlier migrations stay as they were", () => {
	const objects = (l) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of l) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	const upTo = files.indexOf("0012_activity_periods.sql") + 1;
	assert.ok(upTo > 0);
	const before = objects(files.slice(0, upTo - 1)), after = objects(files.slice(0, upTo));
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), ["activity_periods", "activity_periods_kept", "activity_periods_not_removed"]);
});

test("retention: an expired application is deleted by the president only, after selection end + 6 months, once", async () => {
	const db = await setup();
	const out = await rejected(db), kept = await apply(db), accepted = await evaluated(db);
	for (const as of ["v", "md", "pr", "ct", "member"]) assert.equal((await del(db, as, out.id, DUE)).status, 403, as);
	assert.equal((await del(db, null, out.id, DUE)).status, 401);
	assert.equal((await del(db, "h", out.id, DUE)).body.code, "no_end_date");
	assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"))).status, 200);
	assert.equal((await del(db, "h", out.id, LIMIT_DAY)).body.code, "not_due", "the limit day itself is still inside");
	assert.equal((await del(db, "h", accepted.id, DUE)).body.code, "no_end_date", "an accepted one waits for the activity end");
	assert.equal((await del(db, "h", "f".repeat(32), DUE)).status, 404);
	assert.equal((await del(db, "h", "not-an-id", DUE)).status, 400);
	assert.equal((await call(db, "h", "retention/delete", { season: S, id: out.id, extra: 1 }, at(DUE))).status, 400);
	assert.equal(live(db, out.id), 1, "refusals removed nothing");

	assert.deepEqual((await list(db, DUE)).applications.map((a) => a.reference).sort(), [out.reference, kept.reference].sort(), "no final accept = listed");
	const done = await del(db, "h", out.id, DUE);
	assert.equal(done.status, 200, done.text);
	assert.equal(done.body.result, "deleted");
	assert.equal(live(db, out.id), 0);
	assert.equal(count(db, "selection_records", `submission_id = '${out.id}'`), 0, "its records go with it");
	assert.equal(count(db, "application_deletions", `submission_id = '${out.id}'`), 1, "kept as an id only");
	assert.equal(live(db, kept.id) + live(db, accepted.id), 2, "the others stay");
	assert.equal((await del(db, "h", out.id, DUE)).body.result, "no_change");
	assert.deepEqual((await list(db, DUE)).applications.map((a) => a.reference), [kept.reference], "gone from the list");
	assert.equal(count(db, "op_guards"), 0, "no guard row left behind");
});

test("retention: accepted applications wait for the activity end + 12 months; the date is set once, by the president, within its bounds", async () => {
	const db = await setup();
	const accepted = await evaluated(db);
	const setAct = (as, date, today = "2027-09-01") => call(db, as, "retention/activity-end", { season: S, date }, at(today));
	assert.equal((await setAct("h", ACT)).body.code, "no_end_date", "after the selection end only");
	assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"))).status, 200);
	for (const as of ["v", "md", "member"]) assert.equal((await setAct(as, ACT)).status, 403, as);
	assert.equal((await setAct("h", "2027-05-14")).status, 400, "not before the selection end");
	assert.equal((await setAct("h", "2027-09-02")).status, 400, "not after today");
	assert.equal((await setAct("h", "2027-02-30")).status, 400);
	assert.equal((await list(db, ACT_DUE)).accepted.length, 0, "no activity end: nothing listed");
	assert.equal((await setAct("h", ACT)).status, 200);
	assert.equal((await setAct("h", "2027-08-20")).body.code, "already_set");
	assert.throws(() => db.raw.exec("UPDATE activity_periods SET activity_ended_on = '2027-08-20'"), /set once/);
	assert.throws(() => db.raw.exec("DELETE FROM activity_periods"), /set once/);
	assert.deepEqual(db.raw.prepare("SELECT actor, action, target_type, target_id FROM audit_log WHERE action = 'retention.activity_end'").all().map((r) => ({ ...r })),
		[{ actor: mid("h"), action: "retention.activity_end", target_type: "season", target_id: S }]);

	let l = await list(db, ACT_LIMIT);
	assert.equal(l.activityEndedOn, ACT);
	assert.equal(l.acceptedExpiresAfter, ACT_LIMIT);
	assert.deepEqual(l.accepted, [], "the limit day itself is still inside");
	assert.deepEqual(l.applications, [], "an accepted application is never on the 6-month list");
	assert.equal((await del(db, "h", accepted.id, ACT_LIMIT)).body.code, "not_due");
	assert.equal((await del(db, "h", accepted.id, DUE)).body.code, "not_due", "6 months after selection is not enough for an accepted one");
	l = await list(db, ACT_DUE);
	assert.deepEqual(l.accepted.map((a) => [a.reference, a.category]), [[accepted.reference, "accepted"]]);
	const done = await del(db, "h", accepted.id, ACT_DUE);
	assert.equal(done.body.result, "deleted", done.text);
	assert.equal(live(db, accepted.id), 0);
	assert.equal(count(db, "evaluations", `submission_id = '${accepted.id}'`) + count(db, "contact_log", `submission_id = '${accepted.id}'`) + count(db, "assignments", `scope = 'app:${accepted.id}'`), 0);
	assert.deepEqual((await list(db, ACT_DUE)).accepted, []);
	const dump = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM activity_periods").all());
	for (const secret of ["Secret", "테스트지원", "example.com"]) assert.ok(!dump.includes(secret), `no ${secret} kept`);
});

test("retention: a withdrawn accepted application counts as withdrawn (6 months), and a change after the list was read is refused inside the batch", async () => {
	const db = await setup();
	const a = await evaluated(db), b = await rejected(db);
	assert.equal((await call(db, "h", "retention/end", { season: S, date: END }, at("2027-05-20"))).status, 200);
	assert.equal((await call(db, "h", "withdraw", { season: S, id: a.id, channel: "email", identityVerified: true })).status, 200);
	assert.deepEqual((await list(db, DUE)).applications.map((x) => [x.reference, x.category]).sort(), [[a.reference, "withdrawn"], [b.reference, "not_accepted"]].sort());
	assert.equal((await del(db, "h", a.id, DUE)).body.result, "deleted");

	// b turns out accepted between the check and the batch: the guard inside the batch refuses.
	const actor = await loadAdminActor(db, mail("h"), S);
	const real = db.batch.bind(db);
	db.batch = async (l) => {
		db.raw.prepare("INSERT INTO selection_records (submission_id, track, kind, value, at, by, write_id) VALUES (?1, 'player', 'final', 'accept', ?2, ?3, ?4)").run(b.id, AT, mid("h"), `w${++n}`);
		db.batch = real;
		return real(l);
	};
	const r = await retentionDelete(db, { actor, actorEmail: mail("h"), roleSeason: S, season: S, submissionId: b.id, today: DUE });
	assert.equal(r.status, "stale");
	assert.equal(live(db, b.id), 1, "nothing removed");
	assert.equal(count(db, "application_deletions", `submission_id = '${b.id}'`), 0);
	assert.equal(count(db, "op_guards"), 0);

	// The president losing the role in between is refused the same way.
	const c = await rejected(db);
	db.batch = async (l) => { db.raw.prepare("UPDATE role_grants SET revoked_at = ?1, revoked_by = 'setup' WHERE member_id = ?2 AND role = 'H'").run(AT, mid("h")); db.batch = real; return real(l); };
	assert.equal((await retentionDelete(db, { actor, actorEmail: mail("h"), roleSeason: S, season: S, submissionId: c.id, today: DUE })).status, "stale");
	assert.equal(live(db, c.id), 1);
});
