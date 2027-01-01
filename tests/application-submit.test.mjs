// Application B-1: taking applications, against SQLite (node:sqlite) with
// migrations-members 0001 + 0002 applied, through a D1 stand-in whose batch() is one
// transaction. Made-up applicants only (example.com addresses). Turnstile is a
// stand-in passed to the handler; the real Siteverify is never called (makeSiteverify
// is tested with a fake fetch). The real local D1 run is d1/recruit_concurrency_test.mjs.
// Run: node --test tests/application-submit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruit, makeSiteverify, readLimited, SITEVERIFY_URL } from "../functions/api/recruit.js";
import {
	getForm, submitApplication, updateRecruitment, deleteSubmission, exportDeletions, reapplyDeletions, fingerprint, canonicalJson, siteverifyKey, sha256hex,
} from "../src/lib/application/submit.js";
import { seedRecruitment, publishFormVersion, seedDefinitions, maxValidRequest, MAX_BODY_BYTES } from "../src/lib/application/definition.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (f) => readFileSync(new URL(f, MIGRATIONS), "utf8");
const S = "SP27";
const ORIGIN = "http://127.0.0.1:8798";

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

function openRaw(path = ":memory:", upTo = files.length) {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files.slice(0, upTo)) raw.exec(sqlOf(f));
	return raw;
}

/** A seeded database with every window open. */
async function setup(windows = { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" }) {
	const db = wrap(openRaw());
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows });
	return db;
}
const rev = async (db) => (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first()).rev;
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
const rows = (db, sql, ...args) => db.raw.prepare(sql).all(...args);

const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "test.applicant@example.com", kakao_id: "test_kakao_1",
	major: "Statistics", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
};
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
		discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["pr", "club"] }, has_camera: { choice: "no" },
		motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: "More games." },
	returning_manager: { ...COMMON, preferred_teams: { choices: ["match"] }, activity_availability: { choice: "four" }, off_match_availability: { choice: "depends" },
		desired_activity_type: { choice: "dual" }, previous_satisfaction: { choice: "5" }, improvement_feedback: "Clearer tasks." },
};
let keyN = 0;
const newKey = () => `test-key-${String(++keyN).padStart(16, "0")}`;
const body = (form, extra = {}) => ({ idempotencyKey: newKey(), season: S, form, version: 1, rev: 2, answers: structuredClone(SAMPLE[form]), turnstileToken: "pass", ...extra });

/** A Turnstile stand-in that records its calls. */
function verifier(answer = { ok: true }) {
	const calls = [];
	const fn = async (token, opts) => { calls.push({ token, ...opts }); return typeof answer === "function" ? answer(token, opts) : answer; };
	fn.calls = calls;
	return fn;
}
const submit = (db, b, deps = {}) => submitApplication(db, b, { verifyTurnstile: verifier(), ...deps });

function request(b, { method = "POST", headers = {}, raw } = {}) {
	return new Request(`${ORIGIN}/api/recruit/submit`, {
		method,
		body: method === "POST" ? raw ?? JSON.stringify(b) : undefined,
		headers: { Origin: ORIGIN, "X-Kicks-Recruit": "1", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...headers },
	});
}
async function http(db, req, deps = { verifyTurnstile: verifier() }) {
	const res = await handleRecruit(req, { MEMBERS_DB: db }, deps);
	return { status: res.status, text: await res.text(), headers: res.headers };
}

// ---- Schema and seed ----

test("0002 leaves the members tables (0001) exactly as they were", () => {
	const objects = (raw) => raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => ({ ...r }));
	const before = objects(openRaw(":memory:", 1)), after = objects(openRaw(":memory:", 2)); // 0001 + 0002 only (0003 is checked in recruit-selection.test.mjs)
	const names = new Set(before.map((r) => r.name));
	assert.deepEqual(after.filter((r) => names.has(r.name)), before);
	assert.deepEqual(after.filter((r) => !names.has(r.name)).map((r) => r.name).sort(), [
		"application_deletions", "email_outbox", "form_active", "form_versions", "form_versions_no_delete", "form_versions_no_update",
		"recruitment_settings", "recruitment_windows", "selection_tracks", "submission_requests", "submissions",
	]);
});

test("the two player forms open and close apart: only the returning one open, only the new one open", async () => {
	const closed = { player: "scheduled", returning_player: "scheduled", pr: "scheduled", club: "scheduled", match: "scheduled" };
	const forms = Object.keys(SAMPLE);
	for (const [window, open] of [["returning_player", "returning_player"], ["player", "new_player"]]) {
		const db = await setup({ ...closed, [window]: "open" });
		for (const form of forms) {
			assert.equal((await getForm(db, S, form)).body.availability, form === open ? "open" : "scheduled", `${window} open: ${form}`);
			const r = await submit(db, body(form));
			assert.deepEqual([r.status, r.body.code], form === open ? [200, undefined] : [403, "form_closed"], `${window} open: ${form}`);
		}
		assert.deepEqual(rows(db, "SELECT form_code FROM submissions").map((r) => r.form_code), [open]);
		assert.deepEqual(rows(db, "SELECT track FROM selection_tracks").map((r) => r.track), ["player"], "selected on the one player track");
	}
});

test("the save itself looks at the form's own switch, even where the rev did not move", async () => {
	const flip = (db, track, status) => ({ ...db, batch: async (list) => { db.raw.exec(`UPDATE recruitment_windows SET status = '${status}' WHERE track = '${track}'`); return db.batch(list); } });
	for (const [form, own, other] of [["returning_player", "returning_player", "player"], ["new_player", "player", "returning_player"]]) {
		const db = await setup();
		const r = await submit(flip(db, own, "closed"), body(form));
		assert.deepEqual([r.status, r.body.code], [403, "form_closed"], `${form}: its own switch closed just before the save`);
		assert.equal(count(db, "submissions") + count(db, "submission_requests") + count(db, "selection_tracks") + count(db, "email_outbox"), 0);
		db.raw.exec("UPDATE recruitment_windows SET status = 'open'");
		assert.equal((await submit(flip(db, other, "closed"), body(form))).status, 200, `${form}: the other player switch says nothing about it`);
		db.raw.exec(`DELETE FROM recruitment_windows WHERE track = '${own}'`);
		assert.equal((await submit(db, body(form))).status, 403, `${form}: no switch at all is not open`);
	}
});

test("seed: settings, five scheduled windows and version 1 of each form; running it again changes nothing", async () => {
	const db = wrap(openRaw());
	assert.ok((await seedRecruitment(db, S)).changes > 0);
	assert.deepEqual(rows(db, "SELECT season, rev, paused, open_field_phase FROM recruitment_settings").map((r) => ({ ...r })), [{ season: S, rev: 1, paused: 0, open_field_phase: "before" }]);
	assert.deepEqual(rows(db, "SELECT track, status FROM recruitment_windows ORDER BY track").map((r) => `${r.track}:${r.status}`), ["club:scheduled", "match:scheduled", "player:scheduled", "pr:scheduled", "returning_player:scheduled"]);
	assert.equal(count(db, "form_versions"), 4);
	assert.equal(count(db, "form_active", "version = 1"), 4);
	await updateRecruitment(db, S, { windows: { player: "open" }, openFieldPhase: "after", paused: true });
	const snapshot = JSON.stringify(rows(db, "SELECT * FROM recruitment_settings").concat(rows(db, "SELECT * FROM recruitment_windows"), rows(db, "SELECT * FROM form_active")));
	assert.equal((await seedRecruitment(db, S)).changes, 0);
	assert.equal(JSON.stringify(rows(db, "SELECT * FROM recruitment_settings").concat(rows(db, "SELECT * FROM recruitment_windows"), rows(db, "SELECT * FROM form_active"))), snapshot, "current switches and versions kept");
	await assert.rejects(seedRecruitment(db, "XX27"), /season/);
	await assert.rejects(seedRecruitment(db, "SU27"), /season/, "no summer recruiting");
});

test("0024: the returning player form's own switch; never open after it, the other rows as they were", async () => {
	const at = files.indexOf("0024_returning_player_window.sql");
	assert.ok(at > 0);
	const raw = openRaw(":memory:", at);
	for (const [season, player] of [["SP27", "scheduled"], ["FA27", "open"], ["SP28", "closed"], ["FA28", null]]) {
		raw.exec(`INSERT INTO recruitment_settings (season, rev) VALUES ('${season}', 7)`);
		if (player) raw.exec(`INSERT INTO recruitment_windows VALUES ('${season}', 'player', '${player}'), ('${season}', 'pr', 'open'), ('${season}', 'club', 'closed'), ('${season}', 'match', 'scheduled')`);
	}
	const read = () => raw.prepare("SELECT season, track, status FROM recruitment_windows ORDER BY season, track").all().map((r) => ({ ...r }));
	const before = read(), settings = JSON.stringify(raw.prepare("SELECT * FROM recruitment_settings").all());
	assert.throws(() => raw.exec("INSERT INTO recruitment_windows VALUES ('SP27', 'returning_player', 'scheduled')"), /CHECK/, "not possible before it");
	await assert.rejects(seedRecruitment(wrap(openRaw(":memory:", at)), S), /seed_incomplete/, "the seed says so instead of leaving a switch out");
	raw.exec(sqlOf(files[at]));
	const after = read();
	assert.deepEqual(after.filter((r) => r.track !== "returning_player"), before);
	assert.deepEqual(after.filter((r) => r.track === "returning_player").map((r) => `${r.season}:${r.status}`), ["FA27:scheduled", "FA28:scheduled", "SP27:scheduled", "SP28:closed"]);
	assert.equal(JSON.stringify(raw.prepare("SELECT * FROM recruitment_settings").all()), settings);
	assert.throws(() => raw.exec("UPDATE recruitment_windows SET track = 'summer' WHERE track = 'pr' AND season = 'SP27'"), /CHECK/);
	assert.throws(() => raw.exec("UPDATE recruitment_windows SET status = 'paused' WHERE track = 'returning_player'"), /CHECK/);
	assert.throws(() => raw.exec("INSERT INTO recruitment_windows VALUES ('FA29', 'returning_player', 'open')"), /FOREIGN KEY/);
	assert.throws(() => raw.exec("INSERT INTO recruitment_windows VALUES ('SP27', 'returning_player', 'open')"), /UNIQUE/);
	assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
	assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%0024%'").get().n, 0, "no table left under the working name");
});

test("seed refuses to run over a different version 1", async () => {
	const raw = openRaw();
	raw.exec("INSERT INTO recruitment_settings (season) VALUES ('SP27')");
	raw.exec(`INSERT INTO form_versions VALUES ('SP27', 'new_player', 1, '{"schema":1}')`);
	await assert.rejects(seedRecruitment(wrap(raw), S), /seed_conflict/);
});

test("constraints: versions can't change or go, references hold, season and value checks", async () => {
	const db = await setup();
	assert.throws(() => db.raw.exec("UPDATE form_versions SET definition_json = '{}' WHERE form_code = 'new_player'"), /kept as they were/);
	assert.throws(() => db.raw.exec("DELETE FROM form_versions WHERE form_code = 'new_player'"), /kept as they were/);
	assert.throws(() => db.raw.exec("UPDATE form_active SET version = 9 WHERE form_code = 'new_player'"), /FOREIGN KEY/);
	assert.throws(() => db.raw.exec("INSERT INTO recruitment_windows VALUES ('FA27', 'player', 'open')"), /FOREIGN KEY/);
	assert.throws(() => db.raw.exec("INSERT INTO selection_tracks VALUES ('0123456789abcdef0123456789abcdef', 'player', 'received')"), /FOREIGN KEY/);
	for (const bad of ["SP2", "sp27", "XX27", "SPAB", "SP277", "FA2a", "SU27", "SU28"]) assert.throws(() => db.raw.exec(`INSERT INTO recruitment_settings (season) VALUES ('${bad}')`), /CHECK/, bad);
	for (const good of ["FA27", "SP30"]) db.raw.exec(`INSERT INTO recruitment_settings (season) VALUES ('${good}')`);
	assert.throws(() => db.raw.exec("UPDATE recruitment_windows SET status = 'paused' WHERE track = 'player'"), /CHECK/);
	assert.throws(() => db.raw.exec("INSERT INTO submission_requests VALUES ('" + "a".repeat(64) + "', 'gone', 'x', NULL)"), /CHECK/);
});

test("publishing a new form version: only while the form is not open and not paused; rev goes up; D8 checked", async () => {
	const db = await setup({ player: "open", pr: "closed", club: "scheduled", match: "closed" });
	const v2 = structuredClone(seedDefinitions().new_manager);
	v2.questions.find((x) => x.id === "motivation").ko = "지원 동기를 알려주세요.";
	assert.equal((await publishFormVersion(db, S, "new_player", structuredClone(seedDefinitions().new_player))).status, "locked", "player window open");
	await updateRecruitment(db, S, { windows: { returning_player: "open", player: "closed" } });
	assert.equal((await publishFormVersion(db, S, "returning_player", structuredClone(seedDefinitions().returning_player))).status, "locked", "its own window open");
	assert.notEqual((await publishFormVersion(db, S, "new_player", structuredClone(seedDefinitions().new_player))).status, "locked", "the returning form's window does not lock it");
	await updateRecruitment(db, S, { windows: { returning_player: "scheduled", player: "open" } });
	await updateRecruitment(db, S, { paused: true });
	assert.equal((await publishFormVersion(db, S, "new_manager", v2)).status, "locked", "paused");
	await updateRecruitment(db, S, { paused: false });
	const before = await rev(db);
	const r = await publishFormVersion(db, S, "new_manager", v2);
	assert.deepEqual(r, { status: "published", version: 2, warnings: [] });
	assert.equal(await rev(db), before + 1);
	assert.equal(rows(db, "SELECT version FROM form_active WHERE form_code = 'new_manager'")[0].version, 2);
	const retyped = structuredClone(v2);
	retyped.questions.find((x) => x.id === "motivation").type = "text";
	assert.equal((await publishFormVersion(db, S, "new_manager", retyped)).status, "invalid");
	const noTeams = structuredClone(v2);
	noTeams.questions = noTeams.questions.filter((x) => x.id !== "preferred_teams" && x.id !== "has_camera");
	assert.equal((await publishFormVersion(db, S, "new_manager", noTeams)).status, "invalid");
	assert.equal((await publishFormVersion(db, "FA27", "new_manager", v2)).status, "not_found");
});

// ---- Submitting ----

test("each form: accepted once, answers split by reader, tracks and one pending receipt row", async () => {
	const db = await setup();
	for (const form of Object.keys(SAMPLE)) {
		const r = await submit(db, body(form));
		assert.equal(r.status, 200, `${form}: ${JSON.stringify(r.body)}`);
		assert.match(r.body.reference, /^SP27-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
		assert.deepEqual(Object.keys(r.body), ["ok", "reference"]);
		const sub = rows(db, "SELECT * FROM submissions WHERE reference = ?", r.body.reference)[0];
		const general = JSON.parse(sub.answers_general), contact = JSON.parse(sub.answers_contact), academic = JSON.parse(sub.answers_academic), opinion = JSON.parse(sub.answers_opinion);
		assert.deepEqual(Object.keys(contact).sort(), ["email", "kakao_id"]);
		assert.deepEqual(Object.keys(academic).sort(), ["academic_level", "graduation_term", "major"]);
		assert.ok(!("email" in general) && !("major" in general) && !("previous_satisfaction" in general));
		assert.deepEqual(Object.keys(opinion).sort(), form.startsWith("returning") ? ["improvement_feedback", "previous_satisfaction"] : []);
		assert.equal(sub.open_field_phase, form.endsWith("player") ? "before" : null);
		assert.equal(sub.version, 1);
		assert.equal(sub.rev, 2);
		const tracks = rows(db, "SELECT track FROM selection_tracks WHERE submission_id = ? ORDER BY track", sub.submission_id).map((x) => x.track);
		assert.deepEqual(tracks, { new_player: ["player"], returning_player: ["player"], new_manager: ["club", "pr"], returning_manager: ["match"] }[form], form);
		assert.deepEqual(rows(db, "SELECT kind, status FROM email_outbox WHERE submission_id = ?", sub.submission_id).map((x) => ({ ...x })), [{ kind: "receipt", status: "pending" }]);
		assert.equal(rows(db, "SELECT state FROM submission_requests WHERE submission_id = ?", sub.submission_id)[0].state, "done");
	}
	assert.equal(count(db, "submissions"), 4);
	assert.equal(count(db, "selection_tracks", "track = 'player' AND submission_id IN (SELECT submission_id FROM submissions WHERE form_code LIKE '%manager')"), 0, "D4: a dual manager gets no player track");
	assert.equal(count(db, "submission_requests", "length(key_hash) = 64 AND key_hash NOT LIKE 'test-key%'"), 4, "only the key's hash is kept");
});

test("open, closed, paused: per form and per manager team (F07, D9)", async () => {
	const db = await setup({ player: "scheduled", pr: "closed", club: "open", match: "scheduled" });
	assert.equal((await submit(db, body("new_player"))).status, 403, "player window scheduled");
	const closedTeam = await submit(db, body("new_manager", { answers: { ...SAMPLE.new_manager, preferred_teams: { choices: ["pr", "match"] } } }));
	assert.equal(closedTeam.status, 200, "a closed (pr) and a scheduled (match) team can be picked while club is open");
	const id = rows(db, "SELECT submission_id FROM submissions WHERE reference = ?", closedTeam.body.reference)[0].submission_id;
	assert.deepEqual(rows(db, "SELECT track FROM selection_tracks WHERE submission_id = ? ORDER BY track", id).map((x) => x.track), ["match", "pr"]);
	await updateRecruitment(db, S, { windows: { club: "closed" } });
	assert.equal((await submit(db, body("new_manager", { rev: await rev(db) }))).body.code, "form_closed", "no team open");
	await updateRecruitment(db, S, { windows: { club: "open", player: "open" }, paused: true });
	for (const form of Object.keys(SAMPLE)) assert.equal((await submit(db, body(form, { rev: await rev(db) }))).status, 403, `${form} paused`);
	assert.equal(count(db, "submissions"), 1);
	const noTeam = await submit(db, body("new_manager", { rev: await rev(db), answers: { ...SAMPLE.new_manager, preferred_teams: { choices: [] } } }));
	assert.equal(noTeam.status, 403);
	await updateRecruitment(db, S, { paused: false });
	const empty = await submit(db, body("new_manager", { rev: await rev(db), answers: { ...SAMPLE.new_manager, preferred_teams: { choices: [] } } }));
	assert.deepEqual([empty.status, empty.body.errors], [422, [{ id: "preferred_teams", code: "required" }]], "B-F02: never a manager application with no team");
});

test("stale page: another version or settings rev → 409, nothing saved", async () => {
	const db = await setup();
	assert.equal((await submit(db, body("new_player", { version: 2 }))).body.code, "settings_changed");
	assert.equal((await submit(db, body("new_player", { rev: 1 }))).body.code, "settings_changed");
	await updateRecruitment(db, S, { openFieldPhase: "after" });
	assert.equal((await submit(db, body("new_player"))).body.code, "settings_changed", "Open Field switched since the page loaded");
	assert.equal(count(db, "submissions"), 0);
	const after = await submit(db, body("new_player", { rev: 3, answers: { ...SAMPLE.new_player, open_field_availability: { choice: "no" }, open_field_absence_reason: "Made-up." } }));
	assert.equal(after.status, 200);
	assert.equal(rows(db, "SELECT open_field_phase FROM submissions")[0].open_field_phase, "after");
});

test("invalid answers: 422 with ids and codes only, nothing echoed, nothing saved, Turnstile not asked", async () => {
	const db = await setup();
	const v = verifier();
	const secret = "made-up-secret-text-9137";
	const b = body("new_player", { answers: { ...SAMPLE.new_player, email: secret, extra_field: secret, motivation: "x".repeat(1001) } });
	const r = await submit(db, b, { verifyTurnstile: v });
	assert.equal(r.status, 422);
	assert.deepEqual(r.body.errors, [{ id: "extra_field", code: "unknown_field" }, { id: "email", code: "invalid_email" }, { id: "motivation", code: "too_long", max: 1000 }]);
	assert.ok(!JSON.stringify(r.body).includes(secret));
	assert.equal(v.calls.length, 0);
	assert.equal(count(db, "submissions") + count(db, "submission_requests"), 0);
});

test("request shape: anything unexpected is 400 before any lookup", async () => {
	const db = await setup();
	const bad = [
		null, [], { ...body("new_player"), extra: 1 },
		body("new_player", { idempotencyKey: "short" }), body("new_player", { idempotencyKey: "k".repeat(65) }), body("new_player", { idempotencyKey: "a+b/c=".repeat(5) }),
		body("new_player", { season: "XX27" }), body("new_player", { season: "SU27" }), body("new_player", { form: "coach" }), body("new_player", { version: 0 }), body("new_player", { rev: "2" }),
		body("new_player", { answers: [] }), body("new_player", { answers: { a: { b: { c: { d: 1 } } } } }), body("new_player", { answers: { a: Infinity } }),
		body("new_player", { turnstileToken: "" }), body("new_player", { turnstileToken: "t".repeat(2049) }),
	];
	for (const b of bad) assert.equal((await submit(db, b)).status, 400, JSON.stringify(b)?.slice(0, 80));
	assert.equal((await submitApplication(db, body("new_player"), {})).status, 503, "no Turnstile verifier: nothing accepted");
});

test("Turnstile: failure or no answer saves nothing; the check gets a key tied to the request and the token", async () => {
	const db = await setup();
	const b = body("new_player");
	assert.equal((await submit(db, b, { verifyTurnstile: verifier({ ok: false, code: "invalid" }) })).body.code, "turnstile_failed");
	assert.equal((await submit(db, b, { verifyTurnstile: verifier({ ok: false, code: "unavailable" }) })).status, 503);
	assert.equal((await submit(db, b, { verifyTurnstile: async () => { throw new Error("network"); } })).status, 503);
	assert.equal((await submit(db, b, { verifyTurnstile: verifier({ ok: false, code: "duplicate" }) })).status, 403, "duplicate token, key never used: refused");
	assert.equal(count(db, "submissions") + count(db, "submission_requests") + count(db, "email_outbox"), 0);
	const v = verifier();
	const keyHash = await sha256hex(b.idempotencyKey);
	await submit(db, { ...b, idempotencyKey: newKey() }, { verifyTurnstile: v });
	await submit(db, { ...b, idempotencyKey: newKey(), turnstileToken: "pass2" }, { verifyTurnstile: v });
	for (const c of v.calls) assert.match(c.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.notEqual(await siteverifyKey(keyHash, "token-a"), await siteverifyKey(keyHash, "token-b"), "B-F03: a new token is checked afresh");
	assert.equal(await siteverifyKey(keyHash, "token-a"), await siteverifyKey(keyHash, "token-a"));
});

test("resend: the same request key and content gets the same receipt, without Turnstile, even after closing", async () => {
	const db = await setup();
	const b = body("new_manager");
	const first = await submit(db, b);
	const v = verifier({ ok: false, code: "invalid" });
	assert.deepEqual(await submit(db, structuredClone(b), { verifyTurnstile: v }), { ...first, outcome: "resent" });
	await updateRecruitment(db, S, { windows: { pr: "closed", club: "closed", match: "closed" } });
	await updateRecruitment(db, S, { paused: true });
	const again = await submit(db, { ...structuredClone(b), turnstileToken: "a-new-token" }, { verifyTurnstile: v });
	assert.deepEqual([again.status, again.body], [200, first.body]);
	assert.equal(v.calls.length, 0);
	assert.equal(count(db, "submissions"), 1);
	assert.equal(count(db, "email_outbox"), 1);
});

test("B-F01: the same key with any other content is a conflict, never the first receipt", async () => {
	const db = await setup();
	const b = body("new_player", { answers: { ...SAMPLE.new_player, english_name: "Test Applicant", secondary_positions: { choices: ["df", "fw"] }, korean_name: { text: "한글" } } });
	const first = await submit(db, b);
	assert.equal(first.status, 200);
	const variant = (fn) => { const x = structuredClone(b); fn(x); return x; };
	const conflicts = {
		"trailing space": (x) => { x.answers.english_name = "Test Applicant "; },
		"NFD instead of NFC": (x) => { x.answers.korean_name.text = "한글".normalize("NFD"); },
		"null instead of absent": (x) => { x.answers.favorite_team_player = null; },
		"list order": (x) => { x.answers.secondary_positions.choices = ["fw", "df"]; },
		"repeated choice": (x) => { x.answers.secondary_positions.choices = ["df", "fw", "fw"]; },
		"one character": (x) => { x.answers.motivation = "Made-up reason!"; },
		"another rev": (x) => { x.rev = 3; },
		"another form": (x) => { x.form = "returning_player"; },
	};
	for (const [name, fn] of Object.entries(conflicts)) {
		const r = await submit(db, variant(fn));
		assert.deepEqual([r.status, r.body], [409, { ok: false, code: "key_conflict" }], name);
	}
	const reordered = { turnstileToken: "different", answers: Object.fromEntries(Object.entries(b.answers).reverse()), rev: b.rev, version: b.version, form: b.form, season: b.season, idempotencyKey: b.idempotencyKey };
	assert.deepEqual((await submit(db, reordered)).body, first.body, "key order and token don't count");
	assert.equal(count(db, "submissions"), 1);
	assert.equal(canonicalJson({ b: [2, 1], a: { d: null, c: "x" } }), '{"a":{"c":"x","d":null},"b":[2,1]}');
	assert.notEqual(await fingerprint({ ...b, answers: { a: "x" } }), await fingerprint({ ...b, answers: { a: "x ".trim() + " " } }));
});

test("two copies of one request at once: one application, both get its receipt", async () => {
	const db = await setup();
	const b = body("new_player");
	let release;
	const gate = new Promise((r) => { release = r; });
	const slow = verifier(async () => { await gate; return { ok: true }; });
	const both = Promise.all([submit(db, b, { verifyTurnstile: slow }), submit(db, structuredClone(b), { verifyTurnstile: slow })]);
	// Wait for both to reach Turnstile (a fixed 10 ms sleep was too short on a busy machine
	// with the whole suite running, and failed now and then).
	for (const until = Date.now() + 5000; slow.calls.length < 2 && Date.now() < until;) await new Promise((r) => setTimeout(r, 5));
	assert.equal(slow.calls.length, 2, "both passed the key lookup before either was saved");
	release();
	const [x, y] = await both;
	assert.deepEqual([x.status, y.status], [200, 200]);
	assert.equal(x.body.reference, y.body.reference);
	assert.deepEqual([x.outcome, y.outcome].sort(), ["resent", "saved"]);
	assert.equal(count(db, "submissions"), 1);
	assert.equal(count(db, "selection_tracks"), 1);
	assert.equal(count(db, "email_outbox"), 1);
});

test("one key, two different contents at once: the first saved wins, the other is a conflict", async () => {
	const db = await setup();
	const a = body("new_player"), b = { ...structuredClone(a), answers: { ...a.answers, motivation: "Other made-up reason." }, turnstileToken: "other-token" };
	const order = [];
	const v = verifier(async (token) => { await new Promise((r) => setTimeout(r, token === "pass" ? 5 : 15)); order.push(token); return { ok: true }; });
	const [x, y] = await Promise.all([submit(db, a, { verifyTurnstile: v }), submit(db, b, { verifyTurnstile: v })]);
	assert.deepEqual([x.status, y.status], [200, 409]);
	assert.equal(count(db, "submissions"), 1);
	assert.equal(JSON.parse(rows(db, "SELECT answers_general FROM submissions")[0].answers_general).motivation, "Made-up reason.");
});

test("Turnstile says 'already used' because the first copy used the token: that copy's receipt comes back", async () => {
	const db = await setup();
	const b = body("returning_player");
	let firstDone;
	const saved = new Promise((r) => { firstDone = r; });
	// Both copies pass the key lookup; the second's Turnstile answer waits until the
	// first is saved and then says the token was already used.
	const v = verifier(async (token) => (token === "pass" ? { ok: true } : (await saved, { ok: false, code: "duplicate" })));
	const second = submit(db, { ...structuredClone(b), turnstileToken: "second-copy" }, { verifyTurnstile: v });
	const first = submit(db, b, { verifyTurnstile: v });
	const [x, y] = await Promise.all([first.then((r) => (firstDone(), r)), second]);
	assert.equal(v.calls.length, 2, "both reached Turnstile");
	assert.deepEqual(y.body, x.body);
	assert.equal(y.outcome, "resent");
	assert.equal(count(db, "submissions"), 1);
});

test("B-C02: a switch changed after the checks (during Turnstile, or just before the save) → 409, nothing saved", async () => {
	const db = await setup();
	const during = verifier(async () => { await updateRecruitment(db, S, { openFieldPhase: "after" }); return { ok: true }; });
	assert.equal((await submit(db, body("new_player"), { verifyTurnstile: during })).body.code, "settings_changed");
	const r2 = await rev(db);
	const justBefore = { ...db, batch: async (list) => { await updateRecruitment(db, S, { windows: { match: "closed" } }); return db.batch(list); } };
	assert.equal((await submit(justBefore, body("new_manager", { rev: r2 }))).body.code, "settings_changed", "an unrelated team change also counts (rev)");
	const r3 = await rev(db);
	const closing = { ...db, batch: async (list) => { await updateRecruitment(db, S, { windows: { player: "closed" } }); return db.batch(list); } };
	assert.equal((await submit(closing, body("new_player", { rev: r3 }))).body.code, "settings_changed");
	assert.equal(count(db, "submissions") + count(db, "submission_requests") + count(db, "selection_tracks") + count(db, "email_outbox"), 0);
});

test("database trouble: failed before saving → 503 and nothing kept; saved but the answer lost → the receipt", async () => {
	const db = await setup();
	const b = body("new_player");
	const failing = { ...db, batch: async () => { throw new Error("D1 down"); } };
	const r1 = await submit(failing, b);
	assert.deepEqual([r1.status, r1.outcome], [503, "d1_failed"]);
	assert.equal(count(db, "submissions"), 0);
	const r2 = await submit(db, b);
	assert.equal(r2.status, 200, "the same key works once the database is back");
	const b2 = body("new_player");
	const lostAnswer = { ...db, batch: async (list) => { await db.batch(list); throw new Error("connection reset"); } };
	const r3 = await submit(lostAnswer, b2);
	assert.deepEqual([r3.status, r3.outcome], [200, "saved_after_error"]);
	assert.deepEqual((await submit(db, b2)).body, r3.body);
	const unreadable = { ...db, batch: async () => { throw new Error("x"); }, prepare: (sql) => (sql.startsWith("SELECT reference FROM submissions") ? { bind: () => ({ first: async () => { throw new Error("y"); } }) } : db.prepare(sql)) };
	assert.deepEqual([(await submit(unreadable, body("new_player"))).outcome], ["d1_unknown"]);
	assert.equal(count(db, "submissions"), 2);
});

test("reference number taken: another one is drawn; but not when the switches changed too", async () => {
	const db = await setup();
	const fixed = (seed) => (n) => new Uint8Array(n).fill(seed);
	const first = await submit(db, body("new_player"), { random: fixed(1) });
	let draws = 0;
	const collideOnce = (n) => (n === 8 && draws++ === 0 ? new Uint8Array(8).fill(1) : crypto.getRandomValues(new Uint8Array(n)));
	const second = await submit(db, body("new_player"), { random: collideOnce });
	assert.equal(second.status, 200);
	assert.notEqual(second.body.reference, first.body.reference);
	const r = await rev(db);
	const both = { ...db, batch: async (list) => { await updateRecruitment(db, S, { openFieldPhase: "after" }); return db.batch(list); } };
	draws = 0;
	const third = await submit(both, body("new_player", { rev: r }), { random: collideOnce });
	assert.equal(third.body.code, "settings_changed");
	assert.equal(draws, 1, "no second draw once the settings had changed");
	assert.equal(count(db, "submissions"), 2);
});

// ---- Deleting ----

test("delete: one batch removes the application, its tracks, its pending e-mail and its key's content; the id is kept", async () => {
	const db = await setup();
	const b = body("new_manager");
	const kept = await submit(db, body("new_player"));
	const r = await submit(db, b);
	const id = rows(db, "SELECT submission_id FROM submissions WHERE reference = ?", r.body.reference)[0].submission_id;
	const members = JSON.stringify(rows(db, "SELECT * FROM members").concat(rows(db, "SELECT * FROM deletion_ledger")));
	assert.equal(await deleteSubmission(db, id), "deleted");
	assert.equal(count(db, "submissions", `submission_id = '${id}'`), 0);
	assert.equal(count(db, "selection_tracks", `submission_id = '${id}'`), 0);
	assert.equal(count(db, "email_outbox", `submission_id = '${id}'`), 0);
	assert.deepEqual(rows(db, "SELECT * FROM application_deletions").map((x) => ({ ...x })), [{ submission_id: id }], "the id only");
	const keyRow = rows(db, "SELECT * FROM submission_requests WHERE key_hash = ?", await sha256hex(b.idempotencyKey))[0];
	assert.deepEqual({ ...keyRow, key_hash: "-" }, { key_hash: "-", state: "gone", payload_hash: null, submission_id: null });
	assert.equal(count(db, "submissions"), 1, "the other application stays");
	assert.ok(rows(db, "SELECT 1 FROM submissions WHERE reference = ?", kept.body.reference).length);
	assert.equal(JSON.stringify(rows(db, "SELECT * FROM members").concat(rows(db, "SELECT * FROM deletion_ledger"))), members, "members and their ledger untouched");
	assert.equal(await deleteSubmission(db, id), "no_change");
	assert.equal(await deleteSubmission(db, "f".repeat(32)), "not_found");
	assert.equal(await deleteSubmission(db, "not-an-id"), "invalid");
	assert.equal(count(db, "application_deletions"), 1);
	const resend = await submit(db, b);
	assert.deepEqual([resend.status, resend.body], [410, { ok: false, code: "gone" }], "no reference, no answers");
	assert.deepEqual([(await submit(db, { ...b, answers: { ...b.answers, motivation: "x" } })).status], [410]);
	assert.equal(count(db, "submissions"), 1);
});

test("a deleted id can't come back, and a resend racing the deletion gets 410, not a receipt", async () => {
	const db = await setup();
	const r = await submit(db, body("new_player"), { random: (n) => new Uint8Array(n).fill(7) });
	const id = rows(db, "SELECT submission_id FROM submissions")[0].submission_id;
	assert.equal(await deleteSubmission(db, id), "deleted");
	const sameId = await submit(db, body("new_player"), { random: (n) => new Uint8Array(n).fill(7) });
	assert.equal(sameId.status, 503, "the insert is refused for an id in application_deletions");
	assert.equal(count(db, "submissions"), 0);
	assert.ok(r.body.reference);
	// A resend that passed the key lookup before its first copy was saved and deleted.
	const b = body("new_player");
	let release;
	const gate = new Promise((res) => { release = res; });
	const late = submit(db, structuredClone(b), { verifyTurnstile: verifier(async () => { await gate; return { ok: true }; }) });
	await new Promise((res) => setTimeout(res, 5));
	const first = await submit(db, b);
	await deleteSubmission(db, rows(db, "SELECT submission_id FROM submissions WHERE reference = ?", first.body.reference)[0].submission_id);
	release();
	assert.deepEqual((await late).body, { ok: false, code: "gone" });
	assert.equal(count(db, "submissions"), 0);
});

test("restore: an older copy of the database comes back, the kept id list is applied again, twice is the same as once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "recruit-restore-"));
	try {
		const db = await setup();
		const a = body("new_player"), keep = body("returning_manager");
		const ra = await submit(db, a);
		await submit(db, keep);
		db.raw.exec(`VACUUM INTO '${join(dir, "backup.db")}'`);
		const ida = rows(db, "SELECT submission_id FROM submissions WHERE reference = ?", ra.body.reference)[0].submission_id;
		await deleteSubmission(db, ida);
		const list = await exportDeletions(db);
		assert.deepEqual(list, [ida]);
		const restored = wrap(new DatabaseSync(join(dir, "backup.db")));
		restored.raw.exec("PRAGMA foreign_keys = ON");
		assert.equal(count(restored, "submissions"), 2, "the backup still has it");
		assert.equal(count(restored, "application_deletions"), 0);
		const state = () => JSON.stringify(["submissions", "submission_requests", "selection_tracks", "email_outbox", "application_deletions"].map((t) => rows(restored, `SELECT * FROM ${t} ORDER BY 1`)));
		await reapplyDeletions(restored, list);
		const once = state();
		await reapplyDeletions(restored, list);
		assert.equal(state(), once);
		assert.equal(count(restored, "submissions"), 1);
		assert.equal(count(restored, "selection_tracks", `submission_id = '${ida}'`) + count(restored, "email_outbox", `submission_id = '${ida}'`), 0);
		assert.deepEqual(await exportDeletions(restored), list);
		assert.equal((await submit(restored, a)).status, 410, "its key is gone again");
		await assert.rejects(reapplyDeletions(restored, ["bad"]), /ids/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- HTTP ----

test("GET form: the definition, version, rev and what is open; no applications or personal data", async () => {
	const db = await setup({ player: "open", pr: "closed", club: "scheduled", match: "open" });
	await submit(db, body("new_player"));
	const res = await handleRecruit(new Request(`${ORIGIN}/api/recruit/form?season=SP27&form=new_manager`), { MEMBERS_DB: db });
	const data = await res.json();
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
	assert.deepEqual({ ...data, definition: undefined }, { ok: true, season: S, form: "new_manager", version: 1, rev: 2, availability: "open", openFieldPhase: "before", teams: { pr: "closed", club: "scheduled", match: "open" }, definition: undefined });
	assert.deepEqual(data.definition, seedDefinitions().new_manager);
	assert.ok(!JSON.stringify(data).includes("example.com"));
	for (const q of ["season=SP27&form=coach", "season=XX&form=new_player", "season=FA27&form=new_player", "season=SU27&form=new_player"]) {
		assert.equal((await handleRecruit(new Request(`${ORIGIN}/api/recruit/form?${q}`), { MEMBERS_DB: db })).status, 404, q);
	}
	assert.equal((await handleRecruit(new Request(`${ORIGIN}/api/recruit/form?season=SP27&form=new_player`, { method: "POST" }), { MEMBERS_DB: db })).status, 405);
	assert.equal((await handleRecruit(new Request(`${ORIGIN}/api/recruit/other`), { MEMBERS_DB: db })).status, 404);
});

test("POST checks: method, origin, header, site, type, verifier", async () => {
	const db = await setup();
	const b = body("new_player");
	assert.equal((await http(db, request(b, { method: "GET" }))).status, 405);
	assert.equal((await http(db, request(b, { headers: { Origin: "https://example.com" } }))).status, 403);
	assert.equal((await http(db, request(b, { headers: { "X-Kicks-Recruit": "0" } }))).status, 403);
	assert.equal((await http(db, request(b, { headers: { "Sec-Fetch-Site": "cross-site" } }))).status, 403);
	assert.equal((await http(db, request(b, { headers: { "Content-Type": "text/plain" } }))).status, 415);
	assert.equal((await http(db, request(b), {})).status, 503, "no verifier passed: nothing accepted");
	assert.equal((await http(db, request(b, { raw: "{not json" }))).status, 400);
	assert.equal(count(db, "submissions"), 0);
	const ok = await http(db, request(b));
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get("Cache-Control"), "no-store");
	assert.equal(count(db, "submissions"), 1);
});

/** A request-like object whose Content-Length header can say anything. */
function fakeRequest(bytes, contentLength, chunk = 4096) {
	let at = 0;
	const stream = new ReadableStream({ pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(bytes.slice(at, at + chunk)); at += chunk; } });
	const headers = new Headers({ Origin: ORIGIN, "X-Kicks-Recruit": "1", "Content-Type": "application/json" });
	if (contentLength !== undefined) headers.set("Content-Length", String(contentLength));
	return { url: `${ORIGIN}/api/recruit/submit`, method: "POST", headers, body: stream, read: () => at };
}

test("B-F04: 32 KB limit — refused from Content-Length, and counted while reading when it's missing or wrong", async () => {
	const db = await setup();
	const over = new Uint8Array(MAX_BODY_BYTES + 1).fill(0x20);
	assert.equal((await http(db, fakeRequest(over, MAX_BODY_BYTES + 1))).status, 413, "Content-Length over the limit");
	const huge = fakeRequest(new Uint8Array(10 * MAX_BODY_BYTES).fill(0x20), undefined);
	assert.equal((await http(db, huge)).status, 413, "no Content-Length");
	assert.ok(huge.read() <= MAX_BODY_BYTES + 4096, "stopped reading soon after the limit");
	assert.equal((await http(db, fakeRequest(over, 100))).status, 413, "Content-Length says less than is sent");
	assert.equal((await http(db, fakeRequest(new Uint8Array(10), "12abc"))).status, 400);
	assert.deepEqual(await readLimited(fakeRequest(new TextEncoder().encode('{"a":"한"}'), undefined, 3), 100), { text: '{"a":"한"}' }, "a character split across chunks");
	assert.equal((await readLimited(fakeRequest(new Uint8Array([0x7b, 0xff, 0x7d]), 3), 100)).error, "bad_request", "not UTF-8");
	assert.equal(count(db, "submissions"), 0);
});

test("B-F04: the largest valid application of each form is accepted through the HTTP route", async () => {
	const db = await setup();
	for (const [form, def] of Object.entries(seedDefinitions())) {
		const big = { ...maxValidRequest(def, S), version: 1, rev: 2, idempotencyKey: "m".repeat(64 - form.length) + form.replaceAll("_", "-"), turnstileToken: "t".repeat(2048) };
		const text = JSON.stringify(big);
		const size = new TextEncoder().encode(text).length;
		assert.ok(size > 18000 && size <= MAX_BODY_BYTES, `${form}: ${size} bytes`);
		const res = await http(db, request(null, { raw: text }));
		assert.equal(res.status, 200, `${form}: ${res.text}`);
	}
	assert.equal(count(db, "submissions"), 4);
	const long = JSON.parse(rows(db, "SELECT answers_general FROM submissions WHERE form_code = 'new_player'")[0].answers_general).motivation;
	assert.equal([...long].length, 1000);
});

test("makeSiteverify: posts secret, token and its own key (no IP); reads success, duplicate, failure and outages", async () => {
	const PASS = "1x0000000000000000000000000000000AA"; // Cloudflare's public test secret
	const seen = [];
	const fake = (reply) => async (url, init) => { seen.push({ url, body: Object.fromEntries(new URLSearchParams(init.body)) }); return typeof reply === "function" ? reply() : new Response(JSON.stringify(reply), { status: 200 }); };
	const check = (reply, extra) => makeSiteverify({ secret: PASS, fetch: fake(reply), ...extra })("XXXX.DUMMY.TOKEN.XXXX", { idempotencyKey: "0f0e0d0c-0b0a-4908-8706-050403020100" });
	assert.deepEqual(await check({ success: true, hostname: "example.com" }), { ok: true });
	assert.deepEqual(seen[0], { url: SITEVERIFY_URL, body: { secret: PASS, response: "XXXX.DUMMY.TOKEN.XXXX", idempotency_key: "0f0e0d0c-0b0a-4908-8706-050403020100" } });
	assert.deepEqual(await check({ success: true, hostname: "example.com" }, { expectedHostname: "kicksuiuc.com" }), { ok: false, code: "invalid" });
	assert.deepEqual(await check({ success: false, "error-codes": ["timeout-or-duplicate"] }), { ok: false, code: "duplicate" });
	assert.deepEqual(await check({ success: false, "error-codes": ["invalid-input-response"] }), { ok: false, code: "invalid" });
	assert.deepEqual(await check({ success: false, "error-codes": ["internal-error"] }), { ok: false, code: "unavailable" });
	assert.deepEqual(await check(() => new Response("oops", { status: 500 })), { ok: false, code: "unavailable" });
	assert.deepEqual(await check(() => { throw new Error("offline"); }), { ok: false, code: "unavailable" });
	assert.deepEqual(await check(() => new Response("not json", { status: 200 })), { ok: false, code: "unavailable" });
	const hang = makeSiteverify({ secret: PASS, timeoutMs: 20, fetch: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
	assert.deepEqual(await hang("t", {}), { ok: false, code: "unavailable" });
	assert.throws(() => makeSiteverify({ fetch }), /secret/);
});
