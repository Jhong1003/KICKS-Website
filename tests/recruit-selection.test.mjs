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

// md leads player + club proposals; mm and ev are evaluators-to-be; ct has a Club contact task.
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
	await updateRecruitment(db, S, { windows: { player: "open", pr: "open", club: "open", match: "open" } });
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

test("leads: H and V name a board member per track; nobody else; a non-board member can't lead", async () => {
	const db = await setup();
	for (const who of ["md", "tr", "pr", "ev"]) assert.equal((await lead(db, who, "md", "player")).status, 403, who);
	assert.equal((await lead(db, "h", "md", "player")).status, 200);
	assert.equal((await lead(db, "v", "md", "club")).body.result, "applied");
	assert.equal((await lead(db, "h", "md", "club")).body.result, "no_change");
	assert.equal((await lead(db, "h", "pr", "pr")).body.code, "not_board");
	assert.equal((await lead(db, "h", "old", "pr")).body.code, "not_board", "inactive this semester");
	assert.equal((await lead(db, "h", "md", "summer")).status, 400);
	const staff = await call(db, "v", "staff?season=SP27");
	assert.deepEqual(staff.body.staff.find((s) => s.memberId === mid("md")).leads, ["player", "club"]);
	assert.equal((await call(db, "md", "staff?season=SP27")).status, 403);
	assert.equal((await lead(db, "v", "md", "club", false)).body.result, "applied");
	assert.equal(count(db, "selection_leads", "revoked_at IS NULL"), 1);
});

test("evaluators: H and V assign per application, only staff of this semester; others refused", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	for (const who of ["md", "tr", "pr", "mm", "ct"]) assert.equal((await evaluator(db, who, "mm", app.id)).status, 403, who);
	assert.equal((await evaluator(db, "h", "member", app.id)).body.code, "not_staff");
	assert.equal((await evaluator(db, "h", "old", app.id)).body.code, "not_staff");
	assert.equal((await evaluator(db, "h", "mm", "f".repeat(32))).status, 404);
	assert.equal((await evaluator(db, "v", "mm", app.id)).body.result, "applied");
	assert.equal(count(db, "assignments", `kind = 'evaluator' AND scope = 'app:${app.id}' AND revoked_at IS NULL`), 1);
	assert.deepEqual((await call(db, "h", `evaluations?season=SP27&id=${app.id}`)).body.evaluators, [mid("mm")]);
});

// ---- Evaluations ----

test("evaluation: only the assigned evaluator writes their own; N/A kept as N/A; submit needs every item; then locked", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "mm", app.id);
	const save = (who, body) => call(db, who, "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", ...body });
	for (const who of ["pr", "md", "v", "ev"]) {
		assert.equal((await save(who, { scores: { PI01: { score: 3 } } })).status, 403, who);
		assert.equal((await call(db, who === "v" ? "pr" : who, `evaluations?season=SP27&id=${app.id}`)).status, 403);
	}
	const first = await save("mm", { scores: { PI01: { na: true }, PI02: { score: 4, evidence: "사례를 들어 설명함" } } });
	assert.equal(first.status, 200);
	assert.equal(first.body.rev, 1);
	const row = db.raw.prepare("SELECT score, na FROM evaluation_scores WHERE item = 'PI01'").get();
	assert.deepEqual({ ...row }, { score: null, na: 1 }, "N/A is not 0 or 3");
	assert.equal((await save("mm", { scores: {} })).body.code, "stale", "rev null on an existing draft");
	assert.equal((await save("mm", { scores: { PI01: { na: true } }, rev: 1, submit: true })).body.code, "incomplete");
	for (const bad of [{ PI01: { score: 6 } }, { PI01: { score: 3, na: true } }, { OF01: { score: 3 } }, { PI01: { score: 2.5 } }, { PI01: { score: 3, note: "x" } }]) {
		assert.equal((await save("mm", { scores: bad, rev: 1 })).status, 400, JSON.stringify(bad));
	}
	assert.equal((await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "manager_interview", scores: {} })).status, 400, "manager interview on the player track");
	assert.equal((await call(db, "mm", "evaluation", { season: S, id: app.id, track: "club", kind: "manager_interview", scores: {} })).status, 400, "not this application's track");
	const done = await save("mm", { scores: full("player_interview"), overall: "종합 의견 (가상)", rev: 1, submit: true });
	assert.equal(done.body.state, "submitted");
	assert.equal((await save("mm", { scores: full("player_interview", 4), rev: 2 })).body.code, "locked", "submitted: the evaluator can't change it");
	const mine = await call(db, "mm", `evaluations?season=SP27&id=${app.id}`);
	assert.equal(mine.body.evaluations.length, 1);
	assert.equal(mine.body.evaluators, undefined, "an evaluator doesn't see who else evaluates");
	assert.doesNotMatch(mine.text, NO_TOTALS);
	for (const s of SECRET) assert.ok(!mine.text.includes(s), "no answers in evaluations");
});

test("evaluation: evaluators see only their own; H/V see all, with no totals, averages or ranks", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "mm", app.id);
	await evaluator(db, "h", "ev", app.id);
	for (const [who, score] of [["mm", 2], ["ev", 5]]) {
		await call(db, who, "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview", score), submit: true });
		await call(db, who, "evaluation", { season: S, id: app.id, track: "player", kind: "open_field", scores: full("open_field", score) });
	}
	const mm = await call(db, "mm", `evaluations?season=SP27&id=${app.id}`);
	assert.deepEqual([...new Set(mm.body.evaluations.map((e) => e.evaluator))], [mid("mm")]);
	for (const who of ["h", "v"]) {
		const all = await call(db, who, `evaluations?season=SP27&id=${app.id}`);
		assert.equal(all.body.evaluations.length, 4);
		assert.doesNotMatch(all.text, NO_TOTALS);
	}
	for (const who of ["md", "tr", "pr"]) assert.equal((await call(db, who, `evaluations?season=SP27&id=${app.id}`)).status, 403, `${who}: EB without assignment sees none`);
});

test("evaluation: H/V correct with a reason (values before kept); finalize; afterwards only corrections", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "mm", app.id);
	const saved = await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: { PI02: { score: 2 } } });
	const id = saved.body.id;
	const fix = (who, body) => call(db, who, "evaluation/correct", { season: S, evaluationId: id, scores: full("player_interview", 4), ...body });
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 1 })).body.code, "not_submitted");
	assert.equal((await fix("v", { reason: "", rev: 1 })).status, 400, "reason required");
	assert.equal((await fix("v", { reason: "입력 오류", rev: 1, extra: 1 })).status, 400);
	for (const who of ["md", "pr", "mm"]) assert.equal((await fix(who, { reason: "입력 오류", rev: 1 })).status, 403, who);
	const fixed = await fix("v", { reason: "PI02 입력 오류 정정 요청", rev: 1 });
	assert.equal(fixed.body.rev, 2);
	const kept = db.raw.prepare("SELECT reason, before_json, by FROM evaluation_corrections").get();
	assert.equal(kept.reason, "PI02 입력 오류 정정 요청");
	assert.equal(JSON.parse(kept.before_json).scores.PI02.score, 2, "the value before is kept");
	assert.equal(kept.by, mid("v"));
	assert.throws(() => db.raw.exec("UPDATE evaluation_corrections SET reason = 'x'"), /kept as they were/);
	assert.equal((await fix("v", { reason: "다시", rev: 1 })).body.code, "stale");
	await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview"), submit: true, rev: 2 });
	assert.equal((await call(db, "md", "evaluation/finalize", { season: S, evaluationId: id, rev: 3 })).status, 403);
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 3 })).body.rev, 4);
	assert.equal((await call(db, "h", "evaluation/finalize", { season: S, evaluationId: id, rev: 4 })).body.result, "no_change");
	assert.equal((await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview"), rev: 4 })).body.code, "locked");
	assert.equal((await fix("h", { reason: "확정 후 예외 정정", rev: 4 })).status, 200);
	assert.equal(db.raw.prepare("SELECT state FROM evaluations").get().state, "finalized");
	const auditText = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log WHERE action LIKE 'evaluation.%'").all());
	assert.match(auditText, /evaluation\.correct/);
	assert.ok(!auditText.includes("입력 오류") && !auditText.includes("관찰 근거"), "no reason or evaluation text in the audit log");
});

test("evaluation: a task taken back stops the evaluator at once — also a write already past the first check", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	await evaluator(db, "h", "mm", app.id);
	const before = await loadAdminActor(db, mail("mm"), S); // the evaluator as the request saw them
	await evaluator(db, "v", "mm", app.id, false);
	assert.equal((await call(db, "mm", `evaluations?season=SP27&id=${app.id}`)).status, 403);
	assert.equal((await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "open_field", scores: {} })).status, 403);
	const late = await saveOwnEvaluation(db, { actor: before, roleSeason: S, season: S, submissionId: app.id, track: "player", kind: "open_field", scores: {}, rev: null });
	assert.equal(late.status, "forbidden", "the SQL re-checks the task");
	assert.equal(count(db, "evaluations"), 0);
});

// ---- Selection ----

const sel = (db, who, id, track, kind, value, seen) => call(db, who, "selection", { season: S, id, track, kind, value, seen });

test("selection: proposals by H and the track's lead only; final by H only; answers only after a final accept", async () => {
	const db = await setup();
	const player = await apply(db, "new_player");
	const manager = await apply(db, "new_manager"); // club, pr
	await lead(db, "h", "md", "player");
	await lead(db, "h", "md", "club");
	for (const who of ["v", "tr", "pr", "mm", "ct"]) assert.equal((await sel(db, who, player.id, "player", "proposal", "accept", 0)).status, 403, `${who} proposes`);
	assert.equal((await sel(db, "md", manager.id, "pr", "proposal", "accept", 0)).status, 403, "md leads Club, not PR");
	assert.equal((await sel(db, "md", player.id, "player", "proposal", "accept", 0)).status, 200);
	assert.equal((await sel(db, "h", player.id, "player", "proposal", "waitlist", 0)).body.code, "stale", "seen the old state");
	assert.equal((await sel(db, "h", player.id, "player", "proposal", "waitlist", 1)).status, 200);
	for (const who of ["md", "v"]) assert.equal((await sel(db, who, player.id, "player", "final", "accept", 2)).status, 403, `${who} finalizes`);
	assert.equal((await sel(db, "v", player.id, "player", "response", "accepted", 2)).body.code, "not_accepted");
	const [a, b] = await Promise.all([sel(db, "h", player.id, "player", "final", "accept", 2), sel(db, "h", player.id, "player", "final", "reject", 2)]);
	assert.deepEqual([a.status, b.status].sort(), [200, 409], "two screens at once: one wins");
	const last = db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records").get().m;
	const final = db.raw.prepare("SELECT value FROM selection_records WHERE kind = 'final'").get().value;
	if (final === "reject") await sel(db, "h", player.id, "player", "final", "accept", last);
	const seen = db.raw.prepare("SELECT MAX(record_id) AS m FROM selection_records").get().m;
	assert.equal((await sel(db, "pr", player.id, "player", "response", "accepted", seen)).status, 403);
	assert.equal((await sel(db, "ct", player.id, "player", "response", "accepted", seen)).status, 403, "Club contact task doesn't cover a player application");
	assert.equal((await sel(db, "v", player.id, "player", "response", "accepted", seen)).status, 200);
	// Club contact person answers for the Club track of a manager application.
	await sel(db, "h", manager.id, "club", "final", "accept", 0);
	const clubLast = (await call(db, "ct", `selection?season=SP27&id=${manager.id}`)).body.tracks.club.lastRecord;
	assert.equal((await sel(db, "ct", manager.id, "club", "response", "no_response", clubLast)).status, 200);
	assert.equal((await sel(db, "ct", manager.id, "pr", "response", "accepted", 0)).status, 403);
	for (const bad of [["player", "final", "maybe"], ["player", "response", "accept"], ["summer", "final", "accept"], ["player", "vote", "accept"]]) {
		assert.equal((await sel(db, "h", player.id, ...bad, 99)).status, 400, bad.join(" "));
	}
	assert.throws(() => db.raw.exec("UPDATE selection_records SET value = 'reject'"), /added, not changed/);
	assert.equal(count(db, "members", "1") > 0, true);
	assert.equal(count(db, "role_grants", "role = 'PR' AND member_id NOT IN (SELECT member_id FROM members WHERE display_name LIKE 'Test %')"), 0, "nobody registered as a member");
});

test("selection view: H and leads see proposals; EB and contact persons see the final decision and answers; waiting list has no order", async () => {
	const db = await setup();
	const manager = await apply(db, "new_manager");
	await lead(db, "h", "md", "club");
	await sel(db, "md", manager.id, "club", "proposal", "waitlist", 0);
	await sel(db, "h", manager.id, "club", "final", "waitlist", 1);
	const h = await call(db, "h", `selection?season=SP27&id=${manager.id}`);
	assert.deepEqual(Object.keys(h.body.tracks).sort(), ["club", "pr"]);
	assert.equal(h.body.tracks.club.proposals[0].value, "waitlist");
	const md = await call(db, "md", `selection?season=SP27&id=${manager.id}`);
	assert.ok(md.body.tracks.club.proposals, "lead sees its track's proposals");
	assert.equal(md.body.tracks.pr.proposals, undefined, "not another track's");
	const ct = await call(db, "ct", `selection?season=SP27&id=${manager.id}`);
	assert.equal(ct.body.tracks.club.proposals, undefined);
	assert.equal(ct.body.tracks.club.final.value, "waitlist");
	assert.ok(Array.isArray(ct.body.contacts));
	assert.equal((await call(db, "pr", `selection?season=SP27&id=${manager.id}`)).status, 403);
	for (const r of [h, md, ct]) {
		assert.doesNotMatch(r.text, NO_TOTALS);
		assert.doesNotMatch(r.text, /"(position|order|place)"\s*:/, "no waiting-list order");
		for (const s of SECRET) assert.ok(!r.text.includes(s), "no answers in the selection view");
	}
});

// ---- Contacts ----

test("contacts: EB and the covering contact person record when, who, kind and status — never text", async () => {
	const db = await setup();
	const manager = await apply(db, "new_manager");
	const player = await apply(db, "new_player");
	const add = (who, id, body) => call(db, who, "contact", { season: S, id, ...body });
	assert.equal((await add("tr", player.id, { track: null, kind: "interview", status: "contacted" })).status, 200);
	assert.equal((await add("ct", manager.id, { track: "club", kind: "result", status: "confirmed" })).status, 200);
	assert.equal((await add("ct", player.id, { kind: "interview", status: "contacted" })).status, 403);
	assert.equal((await add("pr", player.id, { kind: "interview", status: "contacted" })).status, 403);
	assert.equal((await add("tr", player.id, { kind: "interview", status: "contacted", note: "전화로 일정 안내" })).status, 400, "no text field taken");
	assert.equal((await add("tr", player.id, { kind: "call", status: "contacted" })).status, 400);
	assert.equal((await add("tr", player.id, { track: "club", kind: "interview", status: "contacted" })).status, 400, "not this application's track");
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
		await evaluator(db, "h", "mm", app.id);
		await evaluator(db, "h", "mm", keep.id);
		const e = await call(db, "mm", "evaluation", { season: S, id: app.id, track: "player", kind: "player_interview", scores: full("player_interview") });
		await call(db, "mm", "evaluation", { season: S, id: keep.id, track: "player", kind: "player_interview", scores: full("player_interview") });
		await call(db, "h", "evaluation/correct", { season: S, evaluationId: e.body.id, scores: full("player_interview", 4), reason: "정정", rev: 1 });
		await call(db, "tr", "contact", { season: S, id: app.id, kind: "interview", status: "contacted" });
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

test("a stale lead actor can't propose after the lead was taken back (checked inside the INSERT)", async () => {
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
