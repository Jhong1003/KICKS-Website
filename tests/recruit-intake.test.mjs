// Recruitment Admin-3: staff intake (exception / backup form), answer corrections,
// duplicate links, withdrawals and retention dates through the admin API
// (functions/api/recruit-admin.js + src/lib/application/intake.js + submitStaffApplication),
// against SQLite (node:sqlite) with migrations-members 0001–0004 through a D1 stand-in
// whose batch() is one transaction. Made-up people (<code>@example.test) and applicants
// only; sign-in is a test stand-in passed to the handler.
// Run: node --test tests/recruit-intake.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment, exportDeletions, reapplyDeletions } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { recordSelection } from "../src/lib/application/selection.js";
import { loadAdminActor } from "../src/lib/application/admin.js";
import { addMonths, mayEnter } from "../src/lib/application/intake.js";
import { createMember, grantRole, assign, unassign } from "../src/lib/members/writes.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const ORIGIN = "http://127.0.0.1:8798";
const AT = "2026-12-16T12:00:00Z";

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
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
}

// in: intake task for the player track; wd: withdrawal task for the player track. Since 2026-12-22 neither task grants anything: intake, corrections, links and withdrawals are the president's.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], pr: ["PR"], in: ["CL"], wd: ["MM"], member: [] };
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;
let n = 0;

const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "secret.applicant@example.com", kakao_id: "kakao_secret_1",
	major: "Secret Major", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
};
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
		discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["club"] }, has_camera: { choice: "no" },
		motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: "Secret opinion text." },
};

async function setup({ path = ":memory:", windows = { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } } = {}) {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows });
	const run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	for (const [k, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: `w${++n}` }));
		for (const role of roles) await run(grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: `w${++n}` }));
	}
	await run(assign({ memberId: mid("in"), season: S, kind: "intake", scope: "player", by: "setup", at: AT, writeId: `w${++n}` }));
	await run(assign({ memberId: mid("wd"), season: S, kind: "withdrawal", scope: "player", by: "setup", at: AT, writeId: `w${++n}` }));
	return db;
}

let keyN = 0;
const key = () => `intake-test-key-${String(++keyN).padStart(12, "0")}`;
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
const intakeBody = (db, form, extra = {}) => ({
	idempotencyKey: key(), season: S, form, version: version(db, form), answers: structuredClone(SAMPLE[form]),
	source: "exception", reason: "승인된 예외 접수 (가상)", applicantConfirmed: false, ...extra,
});
const idOf = (db, reference) => db.raw.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").get(reference).submission_id;
async function enter(db, as, form, extra) {
	const r = await call(db, as, "intake", intakeBody(db, form, extra));
	assert.equal(r.status, 200, r.text);
	return { id: idOf(db, r.body.reference), reference: r.body.reference, body: r.body };
}
let pubKey = 0;
async function apply(db, form, answers = SAMPLE[form]) {
	const rev = db.raw.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").get(S).rev;
	const r = await submitApplication(db, { idempotencyKey: `public-key-${String(++pubKey).padStart(14, "0")}`, season: S, form, version: version(db, form), rev, answers: structuredClone(answers), turnstileToken: "pass" },
		{ verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return { id: idOf(db, r.body.reference), reference: r.body.reference };
}

// ---- Migration ----

test("0004 adds only its own objects; 0001–0003 stay as they were", () => {
	const objects = (upTo) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of files.slice(0, upTo)) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	// Later migrations (0005 staff operations) are checked by their own tests.
	assert.deepEqual(files.slice(0, 4), ["0001_members_core.sql", "0002_recruitment.sql", "0003_selection.sql", "0004_intake.sql"]);
	const before = objects(3), after = objects(4);
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), [
		"answer_corrections", "answer_corrections_by_app", "answer_corrections_kept", "intake_backup_response", "intake_records",
		"selection_periods", "selection_periods_kept", "selection_periods_not_removed", "submission_links", "submission_links_live",
		"submission_links_unlink_only", "submissions_keep_linked_primary", "withdrawals", "withdrawals_kept",
	]);
});

// ---- Staff intake ----

test("intake: the president only (V and an intake task are refused); the general switches untouched", async () => {
	const db = await setup({ windows: { player: "closed", returning_player: "closed", pr: "closed", club: "closed", match: "closed" } });
	db.raw.exec("UPDATE recruitment_settings SET paused = 1");
	const before = JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_settings").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_windows").all());
	for (const who of ["v", "in", "pr", "md", "wd", "member"]) {
		assert.equal((await call(db, who, "intake", intakeBody(db, "new_player"))).status, 403, who);
		assert.equal((await call(db, who, "intake/form?season=SP27&form=new_player")).status, 403, who);
	}
	assert.equal(count(db, "submissions"), 0, "refused entries write nothing");
	assert.equal((await call(db, "h", "intake/form?season=SP27&form=new_player")).body.version, 1);
	assert.equal((await call(db, "h", "intake", intakeBody(db, "new_player"))).status, 200);
	assert.equal((await call(db, "h", "intake", intakeBody(db, "new_manager"))).status, 200);
	assert.equal((await call(db, "h", "intake", intakeBody(db, "returning_player"))).status, 200);
	assert.equal(count(db, "selection_tracks", "track = 'player'"), 2, "both player forms on the one player track");
	const after = JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_settings").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_windows").all());
	assert.equal(after, before, "switches and rev unchanged");
	const pub = await submitApplication(db, { idempotencyKey: "public-key-closed-0000001", season: S, form: "new_player", version: 1, rev: 2, answers: SAMPLE.new_player, turnstileToken: "pass" }, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(pub.status, 403, "the public form stays closed");
	assert.equal(count(db, "intake_records", "source = 'exception'"), 3);
	assert.equal(count(db, "email_outbox"), 3, "one pending receipt row each, nothing sent");
	assert.equal(db.raw.prepare("SELECT entered_by FROM intake_records ORDER BY entered_at LIMIT 1").get().entered_by, mid("h"));
});

test("intake: the same request again gives the same receipt and writes nothing twice; other content 409; old version 409", async () => {
	const db = await setup();
	const body = intakeBody(db, "new_manager", { answers: { ...SAMPLE.new_manager, preferred_teams: { choices: ["pr", "club"] } } });
	const [a, b] = await Promise.all([call(db, "h", "intake", body), call(db, "h", "intake", body)]);
	assert.equal(a.body.reference, b.body.reference);
	const again = await call(db, "h", "intake", body);
	assert.equal(again.body.reference, a.body.reference);
	for (const t of ["submissions", "submission_requests", "intake_records", "email_outbox"]) assert.equal(count(db, t), 1, t);
	assert.equal(count(db, "selection_tracks"), 2);
	assert.equal((await call(db, "h", "intake", { ...body, reason: "다른 사유" })).body.code, "key_conflict");
	assert.equal((await call(db, "h", "intake", { ...intakeBody(db, "new_player"), version: 9 })).body.code, "settings_changed");
	for (const bad of [{ reason: "" }, { source: "walk_in" }, { applicantConfirmed: "yes" }, { sourceResponseId: "r1" }, { notCollected: ["kakao_id"] }, { extra: 1 }]) {
		assert.equal((await call(db, "h", "intake", intakeBody(db, "new_player", bad))).status, 400, JSON.stringify(bad));
	}
	const missing = intakeBody(db, "new_player");
	delete missing.answers.motivation;
	const r = await call(db, "h", "intake", missing);
	assert.equal(r.status, 422, "an exception entry is checked like the current form");
	assert.deepEqual(r.body.errors, [{ id: "motivation", code: "required" }]);
});

test("backup form: response id once per semester; the applicant's own time kept apart; questions not collected left empty, never made up", async () => {
	const db = await setup();
	const answers = { ...SAMPLE.new_player };
	delete answers.kakao_id;
	delete answers.expectations;
	const body = intakeBody(db, "new_player", {
		source: "backup_form", reason: "백업 폼 이관 (가상)", answers, sourceResponseId: "2_ABaOnudTest0001", sourceSubmittedAt: "2027-01-12T15:04:00-06:00",
		sourceFormLabel: "SP27 백업 신청서", notCollected: ["kakao_id", "expectations"],
	});
	const r = await call(db, "h", "intake", body);
	assert.equal(r.status, 200, r.text);
	const row = db.raw.prepare("SELECT * FROM intake_records").get();
	assert.equal(row.source_submitted_at, "2027-01-12T15:04:00-06:00");
	assert.notEqual(db.raw.prepare("SELECT submitted_at FROM submissions").get().submitted_at, row.source_submitted_at, "entry time and the applicant's time are not mixed up");
	assert.deepEqual(JSON.parse(row.not_collected_json), ["kakao_id", "expectations"]);
	const stored = { ...JSON.parse(db.raw.prepare("SELECT answers_general, answers_contact FROM submissions").get().answers_contact) };
	assert.equal(stored.kakao_id, undefined, "nothing filled in for a question the form didn't ask");
	const again = await call(db, "h", "intake", { ...body, idempotencyKey: key() });
	assert.equal(again.status, 409);
	assert.equal(again.body.code, "already_imported");
	assert.equal(again.body.reference, r.body.reference);
	assert.equal(count(db, "submissions"), 1);
	// Unknown details stay empty.
	const plain = await call(db, "h", "intake", intakeBody(db, "new_player", { source: "backup_form", sourceResponseId: "2_ABaOnudTest0002" }));
	const second = db.raw.prepare("SELECT source_submitted_at, source_form_label FROM intake_records WHERE submission_id = ?1").get(idOf(db, plain.body.reference));
	assert.deepEqual({ ...second }, { source_submitted_at: null, source_form_label: null });
	for (const nc of [["email"], ["korean_name"], ["nope"]]) {
		assert.equal((await call(db, "h", "intake", intakeBody(db, "new_player", { source: "backup_form", sourceResponseId: `x-${nc}`, notCollected: nc }))).status, 422, String(nc));
	}
	assert.equal((await call(db, "h", "intake", intakeBody(db, "new_manager", { source: "backup_form", sourceResponseId: "x-teams", notCollected: ["preferred_teams"] }))).status, 422);
	// A graduation term or other always-answered type can be not collected too.
	const bare = { korean_name: { notApplicable: true }, english_name: "Backup Person", email: "backup.person@example.com", preferred_teams: { choices: ["club"] } };
	const nc = ["kakao_id", "major", "academic_level", "graduation_term", "discovery_source", "has_camera", "motivation", "activity_availability", "off_match_availability", "desired_activity_type"];
	const minimal = await call(db, "h", "intake", intakeBody(db, "new_manager", { source: "backup_form", sourceResponseId: "x-minimal", answers: bare, notCollected: nc }));
	assert.equal(minimal.status, 200, minimal.text);
	const kept = db.raw.prepare("SELECT answers_general, answers_academic, answers_contact FROM submissions WHERE reference = ?1").get(minimal.body.reference);
	for (const q of nc) assert.ok(!Object.values(kept).some((j) => Object.hasOwn(JSON.parse(j ?? "{}"), q)), `${q} left empty`);
	assert.equal((await call(db, "h", "intake", intakeBody(db, "new_player", { source: "backup_form", sourceResponseId: "x-both", notCollected: ["motivation"] }))).status, 422, "an answer given for a question marked not collected");
});

test("applicant confirmation is recorded only when it happens; possible duplicates pointed out, never merged; player + manager is not a duplicate", async () => {
	const db = await setup();
	const first = await enter(db, "h", "new_player");
	assert.equal(db.raw.prepare("SELECT confirmed_at FROM intake_records").get().confirmed_at, null);
	for (const who of ["pr", "v", "in"]) assert.equal((await call(db, who, "intake/confirm", { season: S, id: first.id })).status, 403, who);
	assert.equal(db.raw.prepare("SELECT confirmed_at FROM intake_records").get().confirmed_at, null, "a refused confirmation records nothing");
	assert.equal((await call(db, "h", "intake/confirm", { season: S, id: first.id })).body.result, "saved");
	assert.equal((await call(db, "h", "intake/confirm", { season: S, id: first.id })).body.result, "no_change");
	const pub = await apply(db, "new_player");
	assert.equal((await call(db, "h", "intake/confirm", { season: S, id: pub.id })).body.code, "not_staff_entry");
	const manager = await call(db, "h", "intake", intakeBody(db, "new_manager"));
	assert.deepEqual(manager.body.possibleDuplicates, [], "a manager application by the same person is normal");
	const dup = await call(db, "h", "intake", intakeBody(db, "new_player"));
	assert.deepEqual(dup.body.possibleDuplicates.sort(), [first.reference, pub.reference].sort());
	assert.equal((await call(db, "in", "intake", intakeBody(db, "new_player"))).status, 403, "an intake task enters nothing");
	assert.equal(count(db, "submission_links"), 0);
	const state = (await call(db, "h", `application?season=SP27&id=${pub.id}`)).body.application.state;
	assert.equal(state.candidates.length, 2);
	assert.equal((await call(db, "pr", `application?season=SP27&id=${pub.id}`)).body.application.state.candidates, undefined);
});

// ---- Corrections ----

test("corrections: the president only, with a reason; the original and every earlier correction kept; same reader limits; no structural fields", async () => {
	const db = await setup();
	const app = await apply(db, "returning_player");
	const original = JSON.stringify(db.raw.prepare("SELECT * FROM submissions").get());
	const fix = (who, questionId, value, reason = "지원자 요청 정정 (가상)") => call(db, who, "correct", { season: S, id: app.id, questionId, value, reason });
	for (const who of ["v", "md", "pr", "in"]) assert.equal((await fix(who, "english_name", "Fixed Name")).status, 403, who);
	assert.equal(count(db, "answer_corrections"), 0, "refused corrections write nothing");
	assert.equal((await fix("h", "english_name", "Fixed Name", "")).status, 400);
	assert.equal((await fix("h", "english_name", "Fixed Name One")).status, 200);
	assert.equal((await fix("h", "english_name", "Fixed Name Two")).status, 200);
	assert.equal((await fix("h", "kakao_id", "kakao_fixed_2")).status, 200);
	assert.equal((await fix("h", "improvement_feedback", "Fixed opinion text.")).status, 200);
	assert.equal(JSON.stringify(db.raw.prepare("SELECT * FROM submissions").get()), original, "original row unchanged");
	assert.equal((await fix("h", "academic_level", { choice: "wizard" })).status, 422);
	assert.equal((await fix("h", "english_name", "x".repeat(300))).status, 422);
	assert.equal((await fix("h", "email", null)).status, 422, "a required answer can't be cleared");
	assert.equal((await fix("h", "match_availability", "four")).status, 422, "a choice needs the choice shape");
	assert.equal((await fix("h", "nope", "x")).status, 400);
	const h = (await call(db, "h", `application?season=SP27&id=${app.id}`)).body.application;
	assert.equal(h.answers.english_name, "Fixed Name Two");
	assert.equal(h.corrections.english_name.original, "Test Applicant");
	assert.deepEqual(h.corrections.english_name.history.map((c) => c.value), ["Fixed Name One", "Fixed Name Two"]);
	assert.equal(h.answers.kakao_id, "kakao_fixed_2");
	const pr = await call(db, "pr", `application?season=SP27&id=${app.id}`);
	assert.equal(pr.body.application.answers.english_name, "Fixed Name Two");
	assert.equal(pr.body.application.answers.kakao_id, "kakao_fixed_2", "every staff member reads contacts now (2026-12-22)");
	assert.equal(pr.body.application.corrections.kakao_id.original, "kakao_secret_1");
	// Every staff member reads the opinions too since 2026-12-22, corrections and their history with them.
	assert.equal(pr.body.application.answers.improvement_feedback, "Fixed opinion text.");
	assert.equal(pr.body.application.corrections.improvement_feedback.original, "Secret opinion text.");
	const member = await call(db, "member", `application?season=SP27&id=${app.id}`);
	assert.equal(member.status, 403, "someone with no staff role reads nothing");
	for (const s of ["Fixed opinion text.", "Secret opinion text.", "kakao_fixed_2"]) assert.ok(!member.text.includes(s));
	const list = await call(db, "pr", "applications?season=SP27");
	assert.match(list.body.applications[0].name, /Fixed Name Two/, "the list shows the corrected name");
	for (const s of ["kakao_fixed_2", "Fixed opinion text."]) assert.ok(!list.text.includes(s));
	const auditText = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log WHERE action = 'answer.correct'").all());
	assert.ok(!auditText.includes("정정") && !auditText.includes("Fixed"), "no reason or value in the audit log");
	assert.throws(() => db.raw.exec("UPDATE answer_corrections SET reason = 'x'"), /added, not changed/);
	const manager = await apply(db, "new_manager");
	assert.equal((await call(db, "h", "correct", { season: S, id: manager.id, questionId: "preferred_teams", value: { choices: ["pr"] }, reason: "x" })).status, 400, "teams decide the tracks");
	assert.ok(!(await call(db, "h", `selection?season=SP27&id=${app.id}`)).text.includes("Fixed opinion text."));
});

// ---- Links ----

test("links: the president only; never itself, across kinds or semesters, or in a chain; both originals and their records stay; a duplicate takes no new records", async () => {
	const db = await setup();
	const a = await apply(db, "new_player"), b = await apply(db, "new_player"), c = await apply(db, "returning_player"), m = await apply(db, "new_manager");
	const link = (who, duplicateId, primaryId, reason = "동일인 확인 (가상)") => call(db, who, "link", { season: S, duplicateId, primaryId, reason });
	for (const who of ["v", "md", "pr", "in"]) assert.equal((await link(who, b.id, a.id)).status, 403, who);
	assert.equal(count(db, "submission_links"), 0, "refused links write nothing");
	assert.equal((await link("h", a.id, a.id)).body.code, "self");
	assert.equal((await link("h", m.id, a.id)).body.code, "different_kind", "a player and a manager application are not duplicates");
	assert.equal((await link("h", b.id, a.id, "")).status, 400);
	// another semester's application
	await seedRecruitment(db, "FA27");
	const otherSeason = await call(db, "h", "intake", { ...intakeBody(db, "new_player"), season: "FA27", version: 1 });
	assert.equal((await link("h", idOf(db, otherSeason.body.reference), a.id)).status, 404);
	await call(db, "h", "evaluator", { season: S, id: b.id, memberId: mid("h"), on: true });
	await call(db, "h", "evaluation", { season: S, id: b.id, track: "player", kind: "player_interview", scores: {} });
	const [x, y] = await Promise.all([link("h", b.id, a.id), link("h", b.id, c.id)]);
	assert.deepEqual([x.status, y.status].sort(), [200, 409], "two links at once for one duplicate: one wins");
	const primary = x.status === 200 ? a : c;
	assert.equal((await link("h", primary.id, b.id)).body.code, "conflict", "no cycle");
	assert.equal((await link("h", c.id === primary.id ? a.id : c.id, b.id)).body.code, "conflict", "a duplicate can't be kept for others");
	assert.equal((await link("h", primary.id, c.id === primary.id ? a.id : c.id)).body.code, "conflict", "the kept one can't become a duplicate while it keeps one");
	assert.equal(count(db, "evaluations", `submission_id = '${b.id}'`), 1, "records stay");
	assert.equal((await call(db, "h", "evaluation", { season: S, id: b.id, track: "player", kind: "open_field", scores: {} })).body.code, "merged");
	assert.equal((await call(db, "h", "selection", { season: S, id: b.id, track: "player", kind: "final", value: "accept", seen: 0 })).body.code, "merged");
	const list = (await call(db, "h", "applications?season=SP27")).body.applications;
	assert.equal(list.find((r) => r.id === b.id).mergedInto, primary.reference);
	assert.throws(() => db.raw.exec("UPDATE submission_links SET reason = 'x'"), /only ever unlinked/);
	for (const who of ["md", "v"]) assert.equal((await call(db, who, "unlink", { season: S, duplicateId: b.id, reason: "x" })).status, 403, who);
	assert.equal((await call(db, "h", "unlink", { season: S, duplicateId: b.id, reason: "다른 사람으로 확인 (가상)" })).body.result, "saved");
	assert.equal((await call(db, "h", "unlink", { season: S, duplicateId: b.id, reason: "again" })).body.result, "no_change");
	assert.throws(() => db.raw.exec("UPDATE submission_links SET unlinked_at = 'x'"), /only ever unlinked/);
	assert.equal((await call(db, "h", "evaluation", { season: S, id: b.id, track: "player", kind: "open_field", scores: {} })).status, 200, "takes records again");
});

// ---- Withdrawal ----

test("withdrawal: the president only (V and a withdrawal task are refused), after a request and an identity check; originals and earlier records kept; no new evaluation or selection record", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	const manager = await apply(db, "new_manager");
	await call(db, "h", "selection", { season: S, id: app.id, track: "player", kind: "final", value: "accept", seen: 0 });
	const w = (who, id, body) => call(db, who, "withdraw", { season: S, id, channel: "kakao", identityVerified: true, ...body });
	for (const who of ["v", "wd", "md", "pr", "in"]) assert.equal((await w(who, app.id)).status, 403, who);
	assert.equal((await w("wd", manager.id)).status, 403);
	assert.equal(count(db, "withdrawals"), 0, "refused withdrawals write nothing");
	assert.equal((await w("h", app.id, { identityVerified: false })).status, 400, "identity check required");
	assert.equal((await w("h", app.id, { channel: "phone" })).status, 400);
	const before = JSON.stringify(db.raw.prepare("SELECT * FROM selection_records").all());
	assert.equal((await w("h", app.id)).body.result, "saved");
	assert.equal((await w("h", app.id, { channel: "email" })).body.result, "no_change");
	assert.equal(JSON.stringify(db.raw.prepare("SELECT * FROM selection_records").all()), before, "the earlier final accept stays as it was");
	assert.equal(count(db, "submissions", `submission_id = '${app.id}'`), 1, "not a deletion");
	const last = db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records").get().m;
	assert.equal((await call(db, "h", "selection", { season: S, id: app.id, track: "player", kind: "response", value: "accepted", seen: last })).body.code, "withdrawn");
	await call(db, "h", "evaluator", { season: S, id: app.id, memberId: mid("h"), on: true });
	assert.equal((await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: {} })).body.code, "withdrawn");
	const detail = (await call(db, "h", `application?season=SP27&id=${app.id}`)).body.application.state;
	assert.equal(detail.withdrawal.channel, "kakao");
	assert.equal(detail.registrable, false, "not for a later member registration");
	assert.throws(() => db.raw.exec("UPDATE withdrawals SET channel = 'email'"), /not changed or undone/);
	// The INSERT itself checks again: a request that passed the first check before the withdrawal landed still writes nothing.
	const blind = { ...db, prepare: (sql) => (/AS w,/.test(sql) ? { bind: () => ({ first: async () => ({ w: 0, m: 0 }) }) } : db.prepare(sql)) };
	const actor = await loadAdminActor(db, mail("h"), S);
	const late = await recordSelection(blind, { actor, roleSeason: S, season: S, submissionId: app.id, track: "player", kind: "final", value: "reject", seen: last });
	assert.notEqual(late.status, "saved");
	assert.equal(JSON.stringify(db.raw.prepare("SELECT * FROM selection_records").all()), before);
});

// ---- Retention ----

test("retention: calendar months, month ends, the boundary day", () => {
	assert.equal(addMonths("2027-05-15", 6), "2027-11-15");
	assert.equal(addMonths("2027-08-31", 6), "2028-02-29");
	assert.equal(addMonths("2026-08-31", 6), "2027-02-28");
	assert.equal(addMonths("2027-12-31", 6), "2028-06-30");
	assert.equal(addMonths("2027-07-31", 6), "2028-01-31");
});

test("retention: the president sets the selection end once; the list is read-only, by each record's own rule, names left out", async () => {
	const db = await setup();
	const accepted = await apply(db, "new_player"), rejected = await apply(db, "new_player"), waiting = await apply(db, "new_player"), none = await apply(db, "new_player"), withdrawn = await apply(db, "new_player"), dupe = await apply(db, "new_player");
	await call(db, "h", "selection", { season: S, id: accepted.id, track: "player", kind: "final", value: "accept", seen: 0 });
	await call(db, "h", "selection", { season: S, id: rejected.id, track: "player", kind: "final", value: "reject", seen: 0 });
	await call(db, "h", "selection", { season: S, id: waiting.id, track: "player", kind: "final", value: "waitlist", seen: 0 });
	await call(db, "h", "selection", { season: S, id: dupe.id, track: "player", kind: "final", value: "accept", seen: 0 });
	await call(db, "h", "contact", { season: S, id: accepted.id, kind: "interview", status: "contacted" });
	await call(db, "h", "contact", { season: S, id: accepted.id, kind: "result", status: "contacted" });
	await call(db, "h", "withdraw", { season: S, id: withdrawn.id, channel: "email", identityVerified: true });
	await call(db, "h", "link", { season: S, duplicateId: dupe.id, primaryId: accepted.id, reason: "동일인 (가상)" });
	const at = (today) => ({ today });
	assert.equal((await call(db, "v", "retention?season=SP27", undefined, at("2028-01-01"))).status, 403);
	assert.deepEqual((await call(db, "h", "retention?season=SP27", undefined, at("2027-05-20"))).body.applications, [], "no end date: nothing listed");
	assert.equal((await call(db, "v", "retention/end", { season: S, date: "2027-05-15" }, at("2027-05-20"))).status, 403);
	assert.equal((await call(db, "h", "retention/end", { season: S, date: "2027-06-01" }, at("2027-05-20"))).status, 400, "not in the future");
	assert.equal((await call(db, "h", "retention/end", { season: S, date: "2027-02-30" }, at("2027-05-20"))).status, 400);
	assert.equal((await call(db, "h", "retention/end", { season: S, date: "2027-05-15" }, at("2027-05-20"))).status, 200);
	assert.equal((await call(db, "h", "retention/end", { season: S, date: "2027-05-01" }, at("2027-05-20"))).body.code, "already_set");
	assert.throws(() => db.raw.exec("UPDATE selection_periods SET selection_ended_on = '2027-09-01'"), /set once/);
	assert.throws(() => db.raw.exec("DELETE FROM selection_periods"), /set once/);
	const onDay = await call(db, "h", "retention?season=SP27", undefined, at("2027-11-15"));
	assert.equal(onDay.body.expiresAfter, "2027-11-15");
	assert.deepEqual([onDay.body.applications.length, onDay.body.records.length], [0, 0], "the limit day itself still inside");
	const after = await call(db, "h", "retention?season=SP27", undefined, at("2027-11-16"));
	const byRef = Object.fromEntries(after.body.applications.map((r) => [r.reference, r.category]));
	assert.deepEqual(byRef, { [rejected.reference]: "not_accepted", [waiting.reference]: "not_accepted", [none.reference]: "not_accepted", [withdrawn.reference]: "withdrawn" });
	assert.equal(byRef[dupe.reference], undefined, "a linked duplicate goes by its own state (accepted), never by the link");
	assert.equal(byRef[accepted.reference], undefined, "an accepted application waits for the membership step");
	assert.deepEqual(after.body.records, [{ id: accepted.id, reference: accepted.reference, form: "new_player", evaluations: 0, contacts: 2, tasks: 0, accepted: true }]);
	assert.ok(!after.text.includes("테스트지원") && !after.text.includes("example.com"), "no names or contacts");
	assert.equal(count(db, "submissions"), 6, "listing deletes nothing");
});

// ---- Deleting ----

test("delete: an application kept by a live duplicate is refused; a duplicate's links go with it; 0004 records removed atomically; re-applied after a restore", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-intake-"));
	try {
		const live = join(dir, "live.sqlite"), backup = join(dir, "backup.sqlite");
		const db = await setup({ path: live });
		const kept = await enter(db, "h", "new_player", { applicantConfirmed: true });
		const dupe = await apply(db, "new_player");
		await call(db, "h", "correct", { season: S, id: kept.id, questionId: "english_name", value: "Fixed", reason: "정정" });
		await call(db, "h", "link", { season: S, duplicateId: dupe.id, primaryId: kept.id, reason: "동일인" });
		await call(db, "h", "withdraw", { season: S, id: kept.id, channel: "kakao", identityVerified: true });
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, backup);
		const refused = await call(db, "h", "delete", { season: S, id: kept.id });
		assert.equal(refused.body.code, "has_duplicates");
		assert.equal(count(db, "submissions"), 2);
		assert.equal(count(db, "intake_records"), 1, "nothing removed by the refused delete");
		assert.equal(count(db, "application_deletions"), 0);
		await call(db, "h", "unlink", { season: S, duplicateId: dupe.id, reason: "삭제 전 해제" });
		assert.equal((await call(db, "h", "delete", { season: S, id: kept.id })).body.result, "deleted");
		for (const t of ["intake_records", "answer_corrections", "withdrawals"]) assert.equal(count(db, t), 0, t);
		assert.equal(count(db, "submission_links"), 0, "the undone link went with it");
		assert.equal(count(db, "submissions"), 1, "the other application stays");
		const restored = wrap(new DatabaseSync(backup));
		restored.raw.exec("PRAGMA foreign_keys = ON");
		assert.equal(count(restored, "submission_links", "unlinked_at IS NULL"), 1, "the older copy still has the live link");
		await reapplyDeletions(restored, await exportDeletions(db));
		assert.equal(count(restored, "submissions", `submission_id = '${kept.id}'`), 0);
		for (const t of ["intake_records", "answer_corrections", "withdrawals", "submission_links"]) assert.equal(count(restored, t), 0, `restored ${t}`);
		assert.equal(count(restored, "submissions", `submission_id = '${dupe.id}'`), 1, "the duplicate stays, as in the live database");
		restored.raw.close();
		db.raw.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mayEnter: the president only — never V, never an intake task, whatever its scope", async () => {
	const db = await setup();
	const as = (k) => loadAdminActor(db, mail(k), S);
	const [h, v, intake, member] = await Promise.all(["h", "v", "in", "member"].map(as));
	assert.equal(mayEnter(intake, ["player"]), false, "an intake task grants nothing (2026-12-22)");
	assert.equal(mayEnter(h, ["player"]), true);
	assert.equal(mayEnter(v, ["player"]), false);
	assert.equal(mayEnter({ ...intake, assignments: [...intake.assignments, { kind: "intake", scope: "*" }] }, []), false, "not even a task with scope *");
	assert.equal(mayEnter(intake, ["club"]), false);
	for (const empty of [[], undefined, null]) {
		assert.equal(mayEnter(intake, empty), false, "an empty list used to pass every()");
		assert.equal(mayEnter(member, empty), false);
		assert.equal(mayEnter(h, empty), true);
		assert.equal(mayEnter(v, empty), false);
	}
});

test("a resend of the president's entry by someone with an intake task: no receipt, no reference", async () => {
	const db = await setup();
	const body = intakeBody(db, "new_player");
	const first = await call(db, "h", "intake", body);
	assert.equal(first.status, 200, JSON.stringify(first.body));
	assert.ok(first.body.reference);
	// An intake task, even for every track, never hands the receipt back.
	await db.batch(assign({ memberId: mid("in"), season: S, kind: "intake", scope: "*", by: mid("h"), at: AT, writeId: "w-all" }).map(([sql, p]) => db.prepare(sql).bind(...p)));
	for (const who of ["in", "v"]) {
		const again = await call(db, who, "intake", body);
		assert.equal(again.status, 403, who);
		assert.equal(again.body.reference, undefined, who);
	}
	assert.equal(count(db, "submissions"), 1);
});
