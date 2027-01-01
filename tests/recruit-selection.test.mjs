// Recruitment Admin-2: evaluations, contact records and selection records through the
// admin API (functions/api/recruit-admin.js + src/lib/application/selection.js), against
// SQLite (node:sqlite) with migrations-members 0001–0003, through a D1 stand-in whose
// batch() is one transaction. Made-up people (<code>@example.test) and made-up
// applicants only; sign-in is a test stand-in passed to the handler.
// Run: node --test tests/recruit-selection.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment, exportDeletions, reapplyDeletions } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { saveOwnEvaluation, recordSelection } from "../src/lib/application/selection.js";
import { loadAdminActor } from "../src/lib/application/admin.js";
import { ITEMS, itemIds } from "../src/lib/application/criteria.js";
import { createMember, grantRole, assign, setTerm } from "../src/lib/members/writes.js";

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

// md is named lead (adds nothing since 2026-12-22); ct has a Club contact task (grants nothing now); only H evaluates.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], tr: ["TR"], pr: ["PR"], mm: ["MM"], ev: ["PR"], ct: ["CL"], member: [], old: ["V"] };
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;
let n = 0;

const SECRET = ["secret.applicant@example.com", "kakao_secret_1", "Secret Major", "Secret opinion text."];
const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: SECRET[0], kakao_id: SECRET[1],
	major: SECRET[2], academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
};
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
		discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["club", "pr"] }, has_camera: { choice: "no" },
		motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: SECRET[3] },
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
		if (k === "ct") await run(assign({ memberId: mid(k), season: S, kind: "contact", scope: "club", by: "setup", at: AT, writeId: `w${++n}` }));
		if (k === "old") await run(setTerm({ memberId: mid(k), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: `w${++n}` }));
	}
	return db;
}

let keyN = 0;
async function apply(db, form) {
	const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first()).rev;
	const body = { idempotencyKey: `sel-test-key-${String(++keyN).padStart(12, "0")}`, season: S, form, version: 1, rev, answers: structuredClone(SAMPLE[form]), turnstileToken: "pass" };
	const r = await submitApplication(db, body, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return { id: (await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(r.body.reference).first()).submission_id, body };
}

const signIn = (req) => (req.headers.get("X-Test-As") ? mail(req.headers.get("X-Test-As")) : null);
async function call(db, as, path, body) {
	const method = body === undefined ? "GET" : "POST";
	const req = new Request(`${ORIGIN}/api/recruit/admin/${path}`, {
		method,
		body: method === "POST" ? JSON.stringify(body) : undefined,
		headers: { ...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json" } : {}), "Sec-Fetch-Site": "same-origin", ...(as ? { "X-Test-As": as } : {}) },
	});
	const res = await handleRecruitAdmin(req, { MEMBERS_DB: db }, { signedInEmail: signIn, roleSeason: S });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) };
}
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
const lead = (db, who, member, track, on = true) => call(db, who, "lead", { season: S, memberId: mid(member), track, on });
const evaluator = (db, who, member, id, on = true) => call(db, who, "evaluator", { season: S, id, memberId: mid(member), on });
const full = (kind, score = 3) => Object.fromEntries(itemIds(kind).map((i, k) => [i, k === 0 ? { na: true, evidence: "관찰 기회 없음" } : { score, evidence: `${i} 관찰 근거` }]));
const NO_TOTALS = /"(total|sum|average|avg|mean|rank|ranking|weighted|cut|pass|passed)"\s*:/i;

// ---- Criteria ----

test("criteria: 6 / 6 / 8 items, five anchors each (100), marked for review", () => {
	assert.deepEqual(Object.fromEntries(Object.entries(ITEMS).map(([k, v]) => [k, v.length])), { player_interview: 6, open_field: 6, manager_interview: 8 });
	assert.equal(Object.values(ITEMS).flat().reduce((n, i) => n + i.anchors.length, 0), 100);
	assert.deepEqual(itemIds("player_interview"), ["PI01", "PI02", "PI03", "PI04", "PI05", "PI06"]);
	const src = readFileSync(new URL("../src/lib/application/criteria.js", import.meta.url), "utf8");
	assert.match(src, /export const ANCHORS_STATUS = "review";/);
});

// ---- Leads and evaluators ----

test("leads: only the president names a board member per track; nobody else; a non-board member can't lead", async () => {
	const db = await setup();
	for (const who of ["v", "md", "tr", "pr", "ev"]) assert.equal((await lead(db, who, "md", "player")).status, 403, who);
	assert.equal(count(db, "selection_leads"), 0, "a refused lead writes nothing");
	assert.equal(count(db, "audit_log", "action LIKE 'lead.%'"), 0);
	assert.equal((await lead(db, "h", "md", "player")).status, 200);
	assert.equal((await lead(db, "h", "md", "club")).body.result, "applied");
	assert.equal((await lead(db, "h", "md", "club")).body.result, "no_change");
	assert.equal((await lead(db, "h", "pr", "pr")).body.code, "not_board");
	assert.equal((await lead(db, "h", "old", "pr")).body.code, "not_board", "inactive this semester");
	assert.equal((await lead(db, "h", "md", "summer")).status, 400);
	const staff = await call(db, "h", "staff?season=SP27");
	assert.deepEqual(staff.body.staff.find((s) => s.memberId === mid("md")).leads, ["player", "club"]);
	for (const who of ["v", "md"]) assert.equal((await call(db, who, "staff?season=SP27")).status, 403, who);
	assert.equal((await lead(db, "h", "md", "club", false)).body.result, "applied");
	assert.equal(count(db, "selection_leads", "revoked_at IS NULL"), 1);
});

test("evaluators: only the president assigns, and only a president can be named; others refused", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	for (const who of ["v", "md", "tr", "pr", "mm", "ct"]) assert.equal((await evaluator(db, who, "h", app.id)).status, 403, who);
	assert.equal((await evaluator(db, "h", "member", app.id)).body.code, "not_staff");
	assert.equal((await evaluator(db, "h", "old", app.id)).body.code, "not_staff");
	assert.equal((await evaluator(db, "h", "h", "f".repeat(32))).status, 404);
	for (const who of ["mm", "v", "md"]) assert.equal((await evaluator(db, "h", who, app.id)).body.code, "not_staff", `${who} isn't president: never named`);
	assert.equal(count(db, "assignments", `kind = 'evaluator'`), 0);
	assert.equal(count(db, "audit_log", "action = 'assign.evaluator'"), 0, "nothing named, no audit row");
	assert.equal((await evaluator(db, "h", "h", app.id)).body.result, "applied");
	assert.equal(count(db, "assignments", `kind = 'evaluator' AND scope = 'app:${app.id}' AND revoked_at IS NULL`), 1);
	assert.deepEqual((await call(db, "h", `evaluations?season=SP27&id=${app.id}`)).body.evaluators, [mid("h")]);
});

// ---- Evaluations ----

/** An evaluator task given straight in the table (as the staff operations could), to someone who isn't president. */
const taskTo = (db, k, id) => db.batch(assign({ memberId: mid(k), season: S, kind: "evaluator", scope: `app:${id}`, by: "setup", at: AT, writeId: `w${++n}` }).map(([sql, p]) => db.prepare(sql).bind(...p)));

test("evaluation: only the president, as the named evaluator, writes; N/A kept as N/A; submit needs every item; then locked", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "h", app.id);
	await taskTo(db, "mm", app.id); // an evaluator task held by a manager counts for nothing now
	const save = (who, body) => call(db, who, "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", ...body });
	for (const who of ["mm", "pr", "md", "v", "ev"]) {
		assert.equal((await save(who, { scores: { PI01: { score: 3 } } })).status, 403, who);
		assert.equal((await call(db, who, `evaluations?season=SP27&id=${app.id}`)).status, 403, who);
	}
	assert.equal(count(db, "evaluations"), 0, "refused writes leave no row");
	const first = await save("h", { scores: { PI01: { na: true }, PI02: { score: 4, evidence: "사례를 들어 설명함" } } });
	assert.equal(first.status, 200);
	assert.equal(first.body.rev, 1);
	const row = db.raw.prepare("SELECT score, na FROM evaluation_scores WHERE item = 'PI01'").get();
	assert.deepEqual({ ...row }, { score: null, na: 1 }, "N/A is not 0 or 3");
	assert.equal((await save("h", { scores: {} })).body.code, "stale", "rev null on an existing draft");
	assert.equal((await save("h", { scores: { PI01: { na: true } }, rev: 1, submit: true })).body.code, "incomplete");
	for (const bad of [{ PI01: { score: 6 } }, { PI01: { score: 3, na: true } }, { OF01: { score: 3 } }, { PI01: { score: 2.5 } }, { PI01: { score: 3, note: "x" } }]) {
		assert.equal((await save("h", { scores: bad, rev: 1 })).status, 400, JSON.stringify(bad));
	}
	assert.equal((await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "manager_interview", scores: {} })).status, 400, "manager interview on the player track");
	assert.equal((await call(db, "h", "evaluation", { season: S, id: app.id, track: "club", kind: "manager_interview", scores: {} })).status, 400, "not this application's track");
	const done = await save("h", { scores: full("player_interview"), overall: "종합 의견 (가상)", rev: 1, submit: true });
	assert.equal(done.body.state, "submitted");
	assert.equal((await save("h", { scores: full("player_interview", 4), rev: 2 })).body.code, "locked", "submitted: no change through the evaluation form");
	const all = await call(db, "h", `evaluations?season=SP27&id=${app.id}`);
	assert.equal(all.body.evaluations.length, 1);
	assert.doesNotMatch(all.text, NO_TOTALS);
	for (const s of SECRET) assert.ok(!all.text.includes(s), "no answers in evaluations");
});

test("evaluation: the president alone sees them, with no totals, averages or ranks; nobody else, task or not", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "h", app.id);
	await taskTo(db, "ev", app.id);
	await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview", 2), submit: true });
	await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "open_field", scores: full("open_field", 5) });
	const all = await call(db, "h", `evaluations?season=SP27&id=${app.id}`);
	assert.equal(all.body.evaluations.length, 2);
	assert.doesNotMatch(all.text, NO_TOTALS);
	for (const who of ["v", "md", "tr", "pr", "ev"]) assert.equal((await call(db, who, `evaluations?season=SP27&id=${app.id}`)).status, 403, who);
});

test("evaluation: the president corrects with a reason (values before kept); finalize; afterwards only corrections", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "h", app.id);
	const saved = await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: { PI02: { score: 2 } } });
	const id = saved.body.id;
	const fix = (who, body) => call(db, who, "evaluation/correct", { season: S, evaluationId: id, scores: full("player_interview", 4), ...body });
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 1 })).body.code, "not_submitted");
	assert.equal((await fix("h", { reason: "", rev: 1 })).status, 400, "reason required");
	assert.equal((await fix("h", { reason: "입력 오류", rev: 1, extra: 1 })).status, 400);
	for (const who of ["v", "md", "pr", "mm"]) assert.equal((await fix(who, { reason: "입력 오류", rev: 1 })).status, 403, who);
	assert.equal(count(db, "evaluation_corrections"), 0, "refused corrections leave nothing");
	const fixed = await fix("h", { reason: "PI02 입력 오류 정정 요청", rev: 1 });
	assert.equal(fixed.body.rev, 2);
	const kept = db.raw.prepare("SELECT reason, before_json, by FROM evaluation_corrections").get();
	assert.equal(kept.reason, "PI02 입력 오류 정정 요청");
	assert.equal(JSON.parse(kept.before_json).scores.PI02.score, 2, "the value before is kept");
	assert.equal(kept.by, mid("h"));
	assert.throws(() => db.raw.exec("UPDATE evaluation_corrections SET reason = 'x'"), /kept as they were/);
	assert.equal((await fix("h", { reason: "다시", rev: 1 })).body.code, "stale");
	await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview"), submit: true, rev: 2 });
	for (const who of ["v", "md"]) assert.equal((await call(db, who, "evaluation/finalize", { season: S, evaluationId: id, rev: 3 })).status, 403, who);
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 3 })).body.rev, 4);
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 4 })).body.result, "no_change");
	assert.equal((await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview"), rev: 4 })).body.code, "locked");
	assert.equal((await fix("h", { reason: "확정 후 예외 정정", rev: 4 })).status, 200);
	assert.equal(db.raw.prepare("SELECT state FROM evaluations").get().state, "finalized");
	const auditText = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log WHERE action LIKE 'evaluation.%'").all());
	assert.match(auditText, /evaluation\.correct/);
	assert.ok(!auditText.includes("입력 오류") && !auditText.includes("관찰 근거"), "no reason or evaluation text in the audit log");
});

test("evaluation: a task taken back stops the evaluator at once — also a write already past the first check", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "h", app.id);
	const before = await loadAdminActor(db, mail("h"), S); // the evaluator as the request saw them
	await evaluator(db, "h", "h", app.id, false);
	assert.equal((await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "open_field", scores: {} })).status, 403);
	const late = await saveOwnEvaluation(db, { actor: before, roleSeason: S, season: S, submissionId: app.id, track: "player", kind: "open_field", scores: {}, rev: null });
	assert.equal(late.status, "forbidden", "the SQL re-checks the task");
	assert.equal(count(db, "evaluations"), 0);
});

// ---- Selection ----

const sel = (db, who, id, track, kind, value, seen) => call(db, who, "selection", { season: S, id, track, kind, value, seen });

test("selection: proposals, final and answers by the president only (a lead or contact task adds nothing); answers only after a final accept", async () => {
	const db = await setup();
	const player = await apply(db, "new_player");
	const manager = await apply(db, "new_manager"); // club, pr
	await lead(db, "h", "md", "player");
	await lead(db, "h", "md", "club");
	for (const who of ["md", "v", "tr", "pr", "mm", "ct"]) assert.equal((await sel(db, who, player.id, "player", "proposal", "accept", 0)).status, 403, `${who} proposes`);
	assert.equal(count(db, "selection_records"), 0, "refused proposals leave nothing");
	assert.equal((await sel(db, "h", player.id, "player", "proposal", "accept", 0)).status, 200);
	assert.equal((await sel(db, "h", player.id, "player", "proposal", "waitlist", 0)).body.code, "stale", "seen the old state");
	assert.equal((await sel(db, "h", player.id, "player", "proposal", "waitlist", 1)).status, 200);
	for (const who of ["md", "v"]) assert.equal((await sel(db, who, player.id, "player", "final", "accept", 2)).status, 403, `${who} finalizes`);
	assert.equal((await sel(db, "h", player.id, "player", "response", "accepted", 2)).body.code, "not_accepted");
	const [a, b] = await Promise.all([sel(db, "h", player.id, "player", "final", "accept", 2), sel(db, "h", player.id, "player", "final", "reject", 2)]);
	assert.deepEqual([a.status, b.status].sort(), [200, 409], "two screens at once: one wins");
	const last = db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records").get().m;
	const final = db.raw.prepare("SELECT value FROM selection_records WHERE kind = 'final'").get().value;
	if (final === "reject") await sel(db, "h", player.id, "player", "final", "accept", last);
	const seen = db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records").get().m;
	for (const who of ["v", "pr", "ct", "tr"]) assert.equal((await sel(db, who, player.id, "player", "response", "accepted", seen)).status, 403, `${who} answers`);
	assert.equal((await sel(db, "h", player.id, "player", "response", "accepted", seen)).status, 200);
	await sel(db, "h", manager.id, "club", "final", "accept", 0);
	assert.equal((await sel(db, "ct", manager.id, "club", "response", "no_response", 1)).status, 403, "a Club contact task no longer answers");
	for (const bad of [["player", "final", "maybe"], ["player", "response", "accept"], ["summer", "final", "accept"], ["player", "vote", "accept"]]) {
		assert.equal((await sel(db, "h", player.id, ...bad, 99)).status, 400, bad.join(" "));
	}
	assert.throws(() => db.raw.exec("UPDATE selection_records SET value = 'reject'"), /added, not changed/);
	assert.equal(count(db, "members", "1") > 0, true);
	assert.equal(count(db, "role_grants", "role = 'PR' AND member_id NOT IN (SELECT member_id FROM members WHERE display_name LIKE 'Test %')"), 0, "nobody registered as a member");
});

test("selection view: the president alone sees proposals, the final decision and answers; waiting list has no order", async () => {
	const db = await setup();
	const manager = await apply(db, "new_manager");
	await lead(db, "h", "md", "club");
	await sel(db, "h", manager.id, "club", "proposal", "waitlist", 0);
	await sel(db, "h", manager.id, "club", "final", "waitlist", 1);
	const h = await call(db, "h", `selection?season=SP27&id=${manager.id}`);
	assert.deepEqual(Object.keys(h.body.tracks).sort(), ["club", "pr"]);
	assert.equal(h.body.tracks.club.proposals[0].value, "waitlist");
	assert.ok(Array.isArray(h.body.contacts));
	for (const who of ["md", "ct", "pr", "v"]) assert.equal((await call(db, who, `selection?season=SP27&id=${manager.id}`)).status, 403, who);
	assert.doesNotMatch(h.text, NO_TOTALS);
	assert.doesNotMatch(h.text, /"(position|order|place)"\s*:/, "no waiting-list order");
	for (const s of SECRET) assert.ok(!h.text.includes(s), "no answers in the selection view");
});

// ---- Contacts ----

test("contacts: the president alone records when, who, kind and status — never text", async () => {
	const db = await setup();
	const manager = await apply(db, "new_manager");
	const player = await apply(db, "new_player");
	const add = (who, id, body) => call(db, who, "contact", { season: S, id, ...body });
	for (const who of ["tr", "v", "pr"]) assert.equal((await add(who, player.id, { track: null, kind: "interview", status: "contacted" })).status, 403, who);
	assert.equal((await add("ct", manager.id, { track: "club", kind: "result", status: "confirmed" })).status, 403, "a contact task no longer records");
	assert.equal(count(db, "contact_log"), 0, "refused contacts leave nothing");
	assert.equal((await add("h", player.id, { track: null, kind: "interview", status: "contacted" })).status, 200);
	assert.equal((await add("h", manager.id, { track: "club", kind: "result", status: "confirmed" })).status, 200);
	assert.equal((await add("h", player.id, { kind: "interview", status: "contacted", note: "전화로 일정 안내" })).status, 400, "no text field taken");
	assert.equal((await add("h", player.id, { kind: "call", status: "contacted" })).status, 400);
	assert.equal((await add("h", player.id, { track: "club", kind: "interview", status: "contacted" })).status, 400, "not this application's track");
	assert.deepEqual(db.raw.prepare("PRAGMA table_info(contact_log)").all().map((c) => c.name), ["contact_id", "submission_id", "track", "kind", "status", "at", "by", "write_id"]);
	assert.throws(() => db.raw.exec("UPDATE contact_log SET status = 'confirmed'"), /added, not changed/);
});

// ---- Deleting, compatibility ----

test("deleting an application takes its evaluations, corrections, contacts and selection records in the same batch; ids only kept; re-applied after a restore", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-sel-"));
	try {
		const live = join(dir, "live.sqlite"), backup = join(dir, "backup.sqlite");
		const db = await setup({ path: live });
		const app = await apply(db, "new_player");
		const keep = await apply(db, "new_player");
		await evaluator(db, "h", "h", app.id);
		await evaluator(db, "h", "h", keep.id);
		const e = await call(db, "h", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview") });
		await call(db, "h", "evaluation", { season: S, id: keep.id, track: "player", kind: "player_interview", scores: full("player_interview") });
		await call(db, "h", "evaluation/correct", { season: S, evaluationId: e.body.id, scores: full("player_interview", 4), reason: "정정", rev: 1 });
		await call(db, "h", "contact", { season: S, id: app.id, kind: "interview", status: "contacted" });
		await sel(db, "h", app.id, "player", "final", "accept", 0);
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, backup);
		assert.deepEqual((await call(db, "h", "delete", { season: S, id: app.id })).body, { ok: true, result: "deleted" });
		for (const t of ["evaluations", "contact_log", "selection_records"]) assert.equal(count(db, t, `submission_id = '${app.id}'`), 0, t);
		assert.equal(count(db, "evaluation_scores", `evaluation_id = '${e.body.id}'`), 0);
		assert.equal(count(db, "evaluation_corrections"), 0);
		assert.equal(count(db, "evaluations"), 1, "the other application's evaluation stays");
		assert.deepEqual(db.raw.prepare("SELECT * FROM application_deletions").all().map((r) => ({ ...r })), [{ submission_id: app.id }]);
		const restored = wrap(new DatabaseSync(backup));
		restored.raw.exec("PRAGMA foreign_keys = ON");
		assert.equal(count(restored, "evaluations"), 2);
		await reapplyDeletions(restored, await exportDeletions(db));
		for (const t of ["submissions", "evaluations", "contact_log", "selection_records"]) assert.equal(count(restored, t, `submission_id = '${app.id}'`), 0, `restored ${t}`);
		assert.equal(count(restored, "evaluation_scores", `evaluation_id = '${e.body.id}'`), 0);
		restored.raw.close();
		db.raw.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("0003 adds only its own tables and leaves 0001/0002 and taking applications as they were", async () => {
	const objects = (upTo) => {
		const raw = new DatabaseSync(":memory:");
		for (const f of files.slice(0, upTo)) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
		return raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	};
	assert.deepEqual(files.slice(0, 3), ["0001_members_core.sql", "0002_recruitment.sql", "0003_selection.sql"]); // later migrations (0004 …) are checked in their own tests
	const before = objects(2), after = objects(3);
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), [
		"contact_log", "contact_log_kept", "evaluation_corrections", "evaluation_corrections_kept", "evaluation_scores", "evaluations",
		"selection_leads", "selection_leads_live", "selection_records", "selection_records_by_track", "selection_records_kept",
	]);
	const db = await setup();
	const app = await apply(db, "returning_player");
	const again = await submitApplication(db, app.body, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(again.status, 200, "the same request still gives the same receipt");
	const opinions = await call(db, "h", `selection?season=SP27&id=${app.id}`);
	assert.ok(!opinions.text.includes(SECRET[3]), "returning players' opinions never in selection");
});

test("a lead, now or as an earlier request saw them, never proposes", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await lead(db, "h", "md", "player");
	const before = await loadAdminActor(db, mail("md"), S);
	await lead(db, "h", "md", "player", false);
	assert.equal((await sel(db, "md", app.id, "player", "proposal", "accept", 0)).status, 403);
	const late = await recordSelection(db, { actor: before, roleSeason: S, season: S, submissionId: app.id, track: "player", kind: "proposal", value: "accept", seen: 0 });
	assert.notEqual(late.status, "saved");
	assert.equal(count(db, "selection_records"), 0);
});

test("a president who loses H while a write is on its way writes nothing (checked again inside the batch)", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	// The H grant is taken away right before the write's batch runs (after the role was read).
	const racing = new Proxy(db, {
		get(target, key) {
			if (key === "batch") return async (statements) => {
				db.raw.prepare("UPDATE role_grants SET revoked_at = '2027-01-01T00:00:00Z', revoked_by = ?2 WHERE member_id = ?1 AND role = 'H'").run(mid("h"), mid("v"));
				return target.batch(statements);
			};
			const value = target[key];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const before = { records: count(db, "selection_records"), audit: count(db, "audit_log"), claims: count(db, "write_claims") };
	const r = await call(racing, "h", "selection", { season: S, id: app.id, track: "player", kind: "final", value: "accept", seen: 0 });
	assert.equal(r.status, 409);
	assert.equal(r.body.code, "stale");
	assert.deepEqual({ records: count(db, "selection_records"), audit: count(db, "audit_log"), claims: count(db, "write_claims") }, before, "nothing written, no audit row, no claimed write id");
	assert.equal(count(db, "op_guards"), 0, "the guard leaves nothing behind");
});
