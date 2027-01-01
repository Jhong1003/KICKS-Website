// Recruitment Admin-1: the recruiting admin API (functions/api/recruit-admin.js +
// src/lib/application/admin.js) against SQLite (node:sqlite) with migrations-members
// 0001 + 0002, through a D1 stand-in whose batch() is one transaction. Made-up people
// (<code>@example.test) and made-up applicants (example.com) only. Sign-in is a test
// stand-in passed to the handler, except where the default (Access only) is checked.
// Run: node --test tests/recruit-admin.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRecruitAdmin, ADMIN_MAX_BYTES } from "../functions/api/recruit-admin.js";
import { submitApplication, updateRecruitment, exportDeletions, reapplyDeletions } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { createMember, grantRole, assign, setTerm } from "../src/lib/members/writes.js";
import { publishForm } from "../src/lib/application/admin.js";
import { WINDOWS } from "../src/lib/application/windows.js";
import { ACTIONS } from "../src/lib/members/authz.js";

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

// Made-up staff: roles this semester, a Club contact task, an inactive vice president.
const PEOPLE = {
	h: ["H"], v: ["V"], md: ["MD"], tr: ["TR"], td: ["TD"], pr: ["PR"], cl: ["CL"], mm: ["MM"],
	ct: ["CL"], ctapp: ["PR"], member: [], old: ["V"],
};
const STAFF_CODES = ["h", "v", "md", "tr", "td", "pr", "cl", "mm", "ct", "ctapp"];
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
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["pr", "club"] }, has_camera: { choice: "no" },
		motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: "Secret opinion text." },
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
		const memberId = `M_${k.toUpperCase().padEnd(16, "0")}`;
		await run(createMember({ memberId, displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: `w${++n}` }));
		for (const role of roles) await run(grantRole({ memberId, season: S, role, by: "setup", at: AT, writeId: `w${++n}` }));
		if (k === "ct") await run(assign({ memberId, season: S, kind: "contact", scope: "club", by: "setup", at: AT, writeId: `w${++n}` }));
		if (k === "old") await run(setTerm({ memberId, season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: `w${++n}` }));
	}
	return db;
}

let keyN = 0;
async function apply(db, form, extra = {}) {
	const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first()).rev;
	const version = (await db.prepare("SELECT version FROM form_active WHERE season = ?1 AND form_code = ?2").bind(S, form).first()).version;
	const body = { idempotencyKey: `admin-test-key-${String(++keyN).padStart(12, "0")}`, season: S, form, version, rev, answers: structuredClone(SAMPLE[form]), turnstileToken: "pass", ...extra };
	const r = await submitApplication(db, body, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	const row = await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(r.body.reference).first();
	return { id: row.submission_id, reference: r.body.reference, body };
}

const signIn = (req) => req.headers.get("X-Test-As") ? mail(req.headers.get("X-Test-As")) : null;
async function call(db, as, path, { body, method = body === undefined ? "GET" : "POST", headers = {}, env = {}, deps } = {}) {
	const req = new Request(`${ORIGIN}/api/recruit/admin/${path}`, {
		method,
		body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
		headers: {
			...(method === "POST" ? { Origin: ORIGIN, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json" } : {}),
			"Sec-Fetch-Site": "same-origin", ...(as ? { "X-Test-As": as } : {}), ...headers,
		},
	});
	const res = await handleRecruitAdmin(req, { MEMBERS_DB: db, ...env }, deps ?? { signedInEmail: signIn, roleSeason: S });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
}
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

// ---- Sign-in and who may do what ----

test("the actions: form edit, delete and switches are the president's; academic and contacts every staff member's (2026-12-22)", () => {
	const STAFF_ROLES = ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"];
	assert.deepEqual(ACTIONS["recruitment.form.edit"].roles, ["H"]);
	assert.deepEqual(ACTIONS["applications.delete"].roles, ["H"]);
	assert.deepEqual(ACTIONS["applications.academic.read"].roles, STAFF_ROLES);
	assert.deepEqual(ACTIONS["applications.contacts.read"].roles, STAFF_ROLES);
	assert.equal(ACTIONS["applications.academic.read"].assignment, undefined, "no task opens academic answers");
	assert.equal(ACTIONS["applications.contacts.read"].assignment, undefined, "no task opens contacts (only a staff role does)");
	assert.deepEqual(ACTIONS["applications.returning_opinions.read"].roles, STAFF_ROLES, "every staff member reads the opinions (2026-12-22)");
	assert.equal(ACTIONS["applications.returning_opinions.read"].assignment, undefined, "no task opens them");
	assert.deepEqual(ACTIONS["recruitment.window.manage"].roles, ["H"]);
});

test("default sign-in is Access only: no local stand-in, no cookie, no header", async () => {
	const db = await setup();
	for (const headers of [{}, { Cookie: "kicks-local-as=H" }, { "X-Test-As": "h" }]) {
		const req = new Request("http://127.0.0.1:8798/api/recruit/admin/me?season=SP27", { headers });
		const res = await handleRecruitAdmin(req, { MEMBERS_DB: db, KICKS_CURRENT_SEASON: S });
		assert.equal(res.status, 401, JSON.stringify(headers));
	}
	const src = readFileSync(new URL("../functions/api/recruit-admin.js", import.meta.url), "utf8");
	assert.doesNotMatch(src, /kicks-local-as|example\.test|LEAGUE_DEV_EMAIL|DEV_EMAIL/);
	assert.match(src, /accessEmail\(request, \{ \.\.\.env, ACCESS_AUD: env\?\.RECRUIT_ACCESS_AUD \}, null\)/);
});

test("the semester whose roles count comes from the server, never the request; none set = 503", async () => {
	const db = await setup();
	assert.equal((await call(db, "h", "me?season=SP27", { deps: { signedInEmail: signIn } })).status, 503);
	const r = await call(db, "h", "me?season=SP27&roleSeason=FA26");
	assert.equal(r.body.roleSeason, S);
	assert.equal((await call(db, "h", "me?season=SP27", { deps: { signedInEmail: signIn, roleSeason: "FA26" } })).status, 403, "no roles in FA26");
});

test("who may open the pages: STAFF this semester; members, inactive, unknown and signed-out people may not", async () => {
	const db = await setup();
	for (const who of STAFF_CODES) for (const path of ["me?season=SP27", "status?season=SP27", "applications?season=SP27"]) {
		assert.equal((await call(db, who, path)).status, 200, `${who} ${path}`);
	}
	for (const [who, status] of [["member", 403], ["old", 403], ["nobody", 403], [null, 401]]) {
		for (const path of ["me?season=SP27", "status?season=SP27", "applications?season=SP27", "application?season=SP27&id=" + "0".repeat(32)]) {
			assert.equal((await call(db, who, path)).status, status, `${who} ${path}`);
		}
	}
});

test("what each role may change: switches, form and delete the president's only — checked by the server for every role", async () => {
	const db = await setup();
	const app = await apply(db, "new_player");
	for (const who of STAFF_CODES) {
		const rev = (await call(db, "h", "status?season=SP27")).body.rev;
		const sw = await call(db, who, "status", { body: { season: S, rev, openFieldPhase: "after" } });
		assert.equal(sw.status, who === "h" ? 200 : 403, `switch ${who}`);
		if (sw.status === 200) await call(db, who, "status", { body: { season: S, rev: rev + 1, openFieldPhase: "before" } });
		assert.equal((await call(db, who, "form?season=SP27&form=new_player")).status, who === "h" ? 200 : 403, `form ${who}`);
		assert.equal((await call(db, who, "form", { body: { season: S, form: "new_player", baseVersion: 1, definition: {} } })).status, who === "h" ? 422 : 403, `publish ${who}`);
		if (who !== "h") {
			assert.equal((await call(db, who, "delete", { body: { season: S, id: app.id } })).status, 403, `delete ${who}`);
			assert.equal(count(db, "submissions"), 1);
		}
	}
	const me = (who) => call(db, who, "me?season=SP27").then((r) => r.body.can);
	assert.deepEqual(await me("h"), { answers: true, academic: true, opinions: true, contacts: "all", window: true, formEdit: true, delete: true });
	assert.deepEqual(await me("v"), { answers: true, academic: true, opinions: true, contacts: "all", window: false, formEdit: false, delete: false });
	assert.deepEqual(await me("pr"), { answers: true, academic: true, opinions: true, contacts: "all", window: false, formEdit: false, delete: false });
	assert.deepEqual(await me("ct"), { answers: true, academic: true, opinions: true, contacts: "all", window: false, formEdit: false, delete: false });
});

test("a failed permission lookup refuses with 503 and nothing else", async () => {
	const db = await setup();
	const broken = { ...db, prepare: (sql) => (/member_emails/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("down"); } }) } : db.prepare(sql)) };
	const r = await call(broken, "h", "applications?season=SP27");
	assert.equal(r.status, 503);
	assert.deepEqual(r.body, { ok: false, code: "unavailable" });
});

// ---- What each person can read ----

test("answers by reader, in the server's answer: every part, returning opinions included, for every STAFF member", async () => {
	const db = await setup();
	const player = await apply(db, "new_player");
	const manager = await apply(db, "new_manager"); // tracks pr, club
	const returning = await apply(db, "returning_player");
	// Whole values, never bare digits: a random id can hold "2028".
	const SECRETS = { contact: ["secret.applicant@example.com", "kakao_secret_1"], academic: ["Secret Major", "\"junior\"", "\"year\":2028"], opinion: ["Secret opinion text."] };
	const has = (text, part) => SECRETS[part].some((s) => text.includes(s));
	for (const who of STAFF_CODES) {
		for (const app of [player, manager, returning]) {
			const r = await call(db, who, `application?season=SP27&id=${app.id}`);
			assert.equal(r.status, 200);
			assert.equal(has(r.text, "contact"), true, `${who} contact ${app.body.form}`);
			assert.equal(has(r.text, "academic"), true, `${who} academic ${app.body.form}`);
			assert.equal(has(r.text, "opinion"), app === returning, `${who} opinion ${app.body.form}`);
			const ids = r.body.application.definition.questions.map((q) => q.id);
			if (app === returning) assert.ok(r.body.application.definition.options.satisfaction, "the opinion's choice list comes with it");
			assert.equal(ids.includes("previous_satisfaction") && ids.includes("improvement_feedback"), app === returning, `${who} opinion questions`);
			assert.equal(ids.includes("major") && ids.includes("graduation_term"), true, `${who} academic questions`);
			assert.equal(ids.includes("email"), true, `${who} contact questions`);
			assert.ok(ids.includes("korean_name") && r.text.includes("테스트지원"), "general answers for every STAFF");
		}
		const list = await call(db, who, "applications?season=SP27");
		assert.equal(list.body.applications.length, 3);
		for (const part of ["contact", "academic", "opinion"]) assert.equal(has(list.text, part), false, `list never carries ${part}`);
	}
	// Not staff this semester: nothing at all, contacts included.
	for (const who of ["member", "old"]) assert.equal((await call(db, who, `application?season=SP27&id=${player.id}`)).status, 403, who);
});

// ---- Switches ----

test("switches: saved only at the rev the screen showed; an old request changes nothing; bad values refused", async () => {
	const db = await setup();
	const start = (await call(db, "h", "status?season=SP27")).body;
	const a = call(db, "h", "status", { body: { season: S, rev: start.rev, windows: { player: "closed" } } });
	const b = call(db, "h", "status", { body: { season: S, rev: start.rev, windows: { player: "scheduled" }, paused: true } });
	const [ra, rb] = await Promise.all([a, b]);
	assert.deepEqual([ra.status, rb.status].sort(), [200, 409]);
	const now = (await call(db, "h", "status?season=SP27")).body;
	assert.equal(now.rev, start.rev + 1);
	assert.equal(now.windows.player, ra.status === 200 ? "closed" : "scheduled");
	assert.equal(now.paused, ra.status === 200 ? false : true, "the stale request's other changes did not land either");
	const stale = await call(db, "h", "status", { body: { season: S, rev: start.rev, openFieldPhase: "after" } });
	assert.equal(stale.status, 409);
	assert.equal(stale.body.code, "stale");
	assert.equal(stale.body.openFieldPhase, "before", "the answer carries the current state");
	for (const bad of [{ windows: { player: "maybe" } }, { windows: { summer: "open" } }, { paused: "yes" }, { openFieldPhase: "during" }, {}, { rev: undefined }, { extra: 1 }]) {
		const before = JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_settings").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_windows").all());
		const r = await call(db, "h", "status", { body: { season: S, rev: now.rev, ...bad } });
		assert.equal(r.status, 400, JSON.stringify(bad));
		assert.equal(JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_settings").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_windows").all()), before);
	}
	assert.equal((await call(db, "h", "status?season=FA27")).status, 404);
	assert.equal((await call(db, "h", "status?season=SU27")).status, 400);
});

test("the returning player form's switch: the president's alone, and each form locked for editing by its own", async () => {
	const db = await setup();
	await close(db, { player: "scheduled", returning_player: "scheduled", pr: "scheduled", club: "scheduled", match: "scheduled" });
	const { rev } = (await call(db, "h", "status?season=SP27")).body;
	for (const who of ["v", "md", "tr", "pr", "in", "member"]) {
		assert.equal((await call(db, who, "status", { body: { season: S, rev, windows: { returning_player: "open" } } })).status, 403, who);
	}
	assert.equal(count(db, "recruitment_windows", "status = 'open'"), 0, "refused: nothing opened");
	const opened = await call(db, "h", "status", { body: { season: S, rev, windows: { returning_player: "open" } } });
	assert.equal(opened.status, 200);
	assert.deepEqual(opened.body.windows, { player: "scheduled", returning_player: "open", pr: "scheduled", club: "scheduled", match: "scheduled" });
	assert.deepEqual(Object.fromEntries(Object.entries(opened.body.forms).map(([f, x]) => [f, x.editable])), { new_player: true, returning_player: false, new_manager: true, returning_manager: true });
	const publish = async (form) => {
		const d = await def1(db, form);
		d.questions.find((q) => q.type === "longtext").ko = "바뀐 문구";
		return call(db, "h", "form", { body: { season: S, form, baseVersion: 1, definition: d } });
	};
	assert.equal((await publish("returning_player")).body.code, "locked");
	assert.equal((await publish("new_player")).status, 200, "the new player form can still be edited");
	// The screen draws exactly the switches there are.
	const page = readFileSync(new URL("../src/pages/admin/recruitment/[...page].astro", import.meta.url), "utf8");
	assert.deepEqual([...page.match(/const WINDOW_LABEL = \{([^}]*)\}/)[1].matchAll(/(\w+):/g)].map((m) => m[1]), WINDOWS);
	// Opened between the editor's check and the save: the INSERT sees it.
	await close(db, { returning_player: "scheduled" });
	const d = await def1(db, "returning_player");
	d.questions.find((q) => q.type === "longtext").ko = "바뀐 문구";
	const late = { ...db, batch: async (list) => { db.raw.exec("UPDATE recruitment_windows SET status = 'open' WHERE track = 'returning_player'"); return db.batch(list); } };
	assert.equal((await publishForm(late, S, "returning_player", 1, d)).status, "locked");
	assert.equal(count(db, "form_versions", "form_code = 'returning_player'"), 1);
});

test("a switch the semester has no row for (a database from before its migration): nothing saved, and said so", async () => {
	const db = await setup();
	db.raw.exec("DELETE FROM recruitment_windows WHERE track = 'returning_player'");
	const all = () => JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_settings").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM recruitment_windows").all());
	const before = all(), { rev } = (await call(db, "h", "status?season=SP27")).body;
	const r = await call(db, "h", "status", { body: { season: S, rev, windows: { player: "closed", returning_player: "open" }, paused: true } });
	assert.deepEqual([r.status, r.body.code], [409, "no_window"]);
	assert.equal(all(), before, "the other changes of the same request did not land either");
	assert.equal((await call(db, "h", "status", { body: { season: S, rev, windows: { player: "closed" } } })).status, 200, "the switches there are still change");
	assert.equal((await call(db, "h", "status", { body: { season: S, rev, windows: { returning_player: "open" } } })).body.code, "no_window", "also at an old rev: never 'saved'");
	await assert.rejects(updateRecruitment(db, S, { windows: { returning_player: "open" } }), /window/);
});

// ---- Form editing ----

const def1 = async (db, form) => JSON.parse((await db.prepare("SELECT definition_json FROM form_versions WHERE season = ?1 AND form_code = ?2 AND version = 1").bind(S, form).first()).definition_json);
const close = async (db, windows) => {
	const rev = (await call(db, "h", "status?season=SP27")).body.rev;
	const r = await call(db, "h", "status", { body: { season: S, rev, windows } });
	assert.equal(r.status, 200);
};

test("form edit: refused while open or paused; after closing, a new version; earlier versions and answers kept", async () => {
	const db = await setup();
	const before = await apply(db, "new_player");
	const answersBefore = db.raw.prepare("SELECT * FROM submissions").all();
	const def = await def1(db, "new_player");
	def.questions.find((q) => q.id === "motivation").ko = "바뀐 문구";
	const publish = (base = 1, d = def) => call(db, "h", "form", { body: { season: S, form: "new_player", baseVersion: base, definition: d } });
	assert.equal((await publish()).body.code, "locked", "open");
	await close(db, { player: "closed" });
	let rev = (await call(db, "h", "status?season=SP27")).body.rev;
	await call(db, "h", "status", { body: { season: S, rev, paused: true } });
	assert.equal((await publish()).body.code, "locked", "paused");
	rev = (await call(db, "h", "status?season=SP27")).body.rev;
	await call(db, "h", "status", { body: { season: S, rev, paused: false } });
	assert.equal(count(db, "form_versions", "form_code = 'new_player'"), 1, "nothing written while locked");

	const ok = await publish();
	assert.equal(ok.status, 200);
	assert.equal(ok.body.version, 2);
	const form = await call(db, "h", "form?season=SP27&form=new_player");
	assert.deepEqual([form.body.version, form.body.versions], [2, [1, 2]]);
	assert.equal(form.body.definition.questions.find((q) => q.id === "motivation").ko, "바뀐 문구");
	assert.deepEqual(db.raw.prepare("SELECT * FROM submissions").all(), answersBefore, "existing answers untouched");
	const old = await call(db, "h", `application?season=SP27&id=${before.id}`);
	assert.equal(old.body.application.version, 1);
	assert.notEqual(old.body.application.definition.questions.find((q) => q.id === "motivation").ko, "바뀐 문구", "shown with the version it was submitted on");
	assert.deepEqual(await def1(db, "new_player"), JSON.parse(db.raw.prepare("SELECT definition_json FROM form_versions WHERE form_code = 'new_player' AND version = 1").get().definition_json));

	// An applicant page still on the old version/rev gets "settings changed" (B-2 reloads the form).
	rev = (await call(db, "h", "status?season=SP27")).body.rev;
	await call(db, "h", "status", { body: { season: S, rev, windows: { player: "open" } } });
	const late = await submitApplication(db, { ...before.body, idempotencyKey: "admin-test-key-late-0000000001" }, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(late.status, 409);
	assert.equal(late.body.code, "settings_changed");

	// The editor's base version is old now: refused, nothing written.
	await close(db, { player: "closed" });
	assert.equal((await publish(1)).body.code, "stale");
	assert.equal(count(db, "form_versions", "form_code = 'new_player'"), 2);
});

test("form edit: two presidents' tabs publishing on the same version — one wins, the other is told", async () => {
	const db = await setup();
	await close(db, { player: "closed" });
	const a = await def1(db, "new_player"), b = await def1(db, "new_player");
	a.questions.find((q) => q.id === "motivation").ko = "A";
	b.questions.find((q) => q.id === "motivation").ko = "B";
	const [ra, rb] = await Promise.all([a, b].map((d) => call(db, "h", "form", { body: { season: S, form: "new_player", baseVersion: 1, definition: d } })));
	assert.deepEqual([ra.status, rb.status].sort(), [200, 409]);
	assert.equal(count(db, "form_versions", "form_code = 'new_player'"), 2);
});

test("form edit keeps D6–D8 and the policy locks (422, nothing written)", async () => {
	const db = await setup();
	await close(db, { player: "closed", pr: "closed", club: "closed", match: "closed" });
	const tryIt = async (form, change) => {
		const d = await def1(db, form);
		change(d);
		const r = await call(db, "h", "form", { body: { season: S, form, baseVersion: 1, definition: d } });
		return r;
	};
	const cases = [
		["new_player", (d) => { d.questions.find((q) => q.id === "email").access = "general"; }],
		["new_player", (d) => { d.questions.find((q) => q.id === "major").access = "general"; }],
		["new_player", (d) => { d.questions = d.questions.filter((q) => q.id !== "email"); }],
		["new_player", (d) => { d.questions.find((q) => q.id === "email").required = false; }],
		["new_manager", (d) => { d.questions.find((q) => q.id === "preferred_teams").required = false; }],
		["new_manager", (d) => { d.options.team = d.options.team.filter((o) => o.code !== "match"); }],
		["new_player", (d) => { d.questions.find((q) => q.id === "motivation").type = "text"; }],
		["new_player", (d) => { d.questions.push({ id: "q_newgraduation", type: "graduation", en: "x", ko: "x", required: false, access: "general" }); }],
		["returning_player", (d) => { d.questions.find((q) => q.id === "previous_satisfaction").access = "general"; }],
	];
	for (const [form, change] of cases) {
		const r = await tryIt(form, change);
		assert.equal(r.status, 422, `${form} ${change}`);
		assert.ok(r.body.errors.length > 0);
	}
	assert.equal(count(db, "form_versions"), 4, "nothing written");
	// A deleted question never comes back (D8).
	const d = await def1(db, "new_player");
	d.questions = d.questions.filter((q) => q.id !== "expectations");
	assert.equal((await call(db, "h", "form", { body: { season: S, form: "new_player", baseVersion: 1, definition: d } })).status, 200);
	const back = await def1(db, "new_player");
	assert.equal((await call(db, "h", "form", { body: { season: S, form: "new_player", baseVersion: 2, definition: back } })).status, 422);
	// A new general question: published, flagged for the privacy review.
	const add = JSON.parse(db.raw.prepare("SELECT definition_json FROM form_versions WHERE form_code = 'new_player' AND version = 2").get().definition_json);
	add.questions.push({ id: "q_abcdefghij", type: "longtext", en: "Anything else?", ko: "더 하고 싶은 말", required: false, access: "general", maxChars: 300 });
	const r = await call(db, "h", "form", { body: { season: S, form: "new_player", baseVersion: 2, definition: add } });
	assert.equal(r.status, 200);
	assert.deepEqual(r.body.warnings.map((w) => w.code), ["v01_review"]);
});

// ---- Deleting ----

test("delete (president): one batch — the row, tracks, pending e-mail and key; ledger keeps the id only; the same key is gone", async () => {
	const db = await setup();
	const app = await apply(db, "new_manager");
	const keep = await apply(db, "new_player");
	const audit = count(db, "audit_log");
	const r = await call(db, "h", "delete", { body: { season: S, id: app.id } });
	assert.deepEqual(r.body, { ok: true, result: "deleted" });
	assert.equal(count(db, "submissions", `submission_id = '${app.id}'`), 0);
	assert.equal(count(db, "selection_tracks", `submission_id = '${app.id}'`), 0);
	assert.equal(count(db, "email_outbox", `submission_id = '${app.id}'`), 0, "no receipt e-mail will be sent");
	assert.equal(count(db, "submission_requests", "state = 'gone' AND submission_id IS NULL AND payload_hash IS NULL"), 1);
	assert.deepEqual(db.raw.prepare("SELECT * FROM application_deletions").all().map((x) => ({ ...x })), [{ submission_id: app.id }], "id only: no who, when or why");
	assert.equal(count(db, "audit_log"), audit, "no audit row for the deletion");
	assert.equal(count(db, "submissions"), 1, "the other application stays");
	assert.equal((await call(db, "h", `application?season=SP27&id=${app.id}`)).status, 404);
	assert.ok(!(await call(db, "h", "applications?season=SP27")).text.includes(app.id));
	const again = await submitApplication(db, app.body, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(again.status, 410, "the same request key can't bring it back");
	assert.deepEqual((await call(db, "h", "delete", { body: { season: S, id: app.id } })).body, { ok: true, result: "no_change" });
	assert.equal((await call(db, "h", "delete", { body: { season: S, id: "f".repeat(32) } })).status, 404);
	assert.equal((await call(db, "h", "delete", { body: { season: S, id: "not-an-id" } })).status, 400);
	assert.equal((await call(db, "h", "delete", { body: { season: S, id: keep.id, why: "x" } })).status, 400, "no reason field taken");
	assert.equal(count(db, "submissions"), 1);
});

test("delete stays applied after restoring an older copy (the kept id list)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kicks-admin-"));
	try {
		const live = join(dir, "live.sqlite"), backup = join(dir, "backup.sqlite");
		const db = await setup({ path: live });
		const app = await apply(db, "new_player");
		db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(live, backup);
		assert.equal((await call(db, "h", "delete", { body: { season: S, id: app.id } })).status, 200);
		const ids = await exportDeletions(db);
		const restored = wrap(new DatabaseSync(backup));
		assert.equal(count(restored, "submissions"), 1, "the older copy still has it");
		await reapplyDeletions(restored, ids);
		assert.equal(count(restored, "submissions"), 0);
		assert.equal(count(restored, "email_outbox"), 0);
		restored.raw.close();
		db.raw.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- Requests ----

test("HTTP: same origin, own header, JSON, size, methods, routes; every answer no-store", async () => {
	const db = await setup();
	const body = { season: S, rev: 2, openFieldPhase: "after" };
	const cases = [
		[{ headers: { Origin: "https://evil.example" } }, 403],
		[{ headers: { "X-Kicks-Recruit-Admin": "0" } }, 403],
		[{ headers: { "Sec-Fetch-Site": "cross-site" } }, 403],
		[{ headers: { "Content-Type": "text/plain" } }, 415],
		[{ body: "{not json" }, 400],
		[{ body: "[]" }, 400],
		[{ body: JSON.stringify({ ...body, pad: "x".repeat(ADMIN_MAX_BYTES) }) }, 413],
	];
	for (const [opts, status] of cases) {
		const r = await call(db, "h", "status", { body: opts.body ?? body, headers: opts.headers ?? {} });
		assert.equal(r.status, status, JSON.stringify(opts).slice(0, 80));
		assert.equal(r.headers.get("Cache-Control"), "no-store");
	}
	assert.equal((await call(db, "h", "applications?season=SP27", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
	assert.equal((await call(db, "h", "delete", { method: "GET" })).status, 405);
	assert.equal((await call(db, "h", "applications", { body: { season: S } })).status, 405);
	assert.equal((await call(db, "h", "nope?season=SP27")).status, 404);
	assert.equal((await call(db, "h", "status")).status, 400, "season required");
	assert.equal(db.raw.prepare("SELECT open_field_phase FROM recruitment_settings").get().open_field_phase, "before", "no refused request changed anything");
});
