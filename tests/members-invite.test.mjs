// One-time join links for accepted players (src/lib/members/invite.js), end to end: the
// president's routes (functions/api/recruit-admin.js), the person's sign-in (functions/api/
// auth.js) and what is left in the database, against SQLite with every migrations-members file.
// Google is a stand-in whose "ID token" is the claims themselves. Made-up people only.
// Run: node --test tests/members-invite.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleAuth, JOIN_COOKIE } from "../functions/api/auth.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { SESSION_COOKIE, LOGIN_COOKIE } from "../src/lib/members/login.js";
import { INVITE_DAYS, redeemInvite, createInvite } from "../src/lib/members/invite.js";
import { autoLinkPlayers, readMembers, listRequests } from "../src/lib/members/join.js";
import { createMember, grantRole, revokeRole, setTerm } from "../src/lib/members/writes.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import { submitApplication, updateRecruitment, deleteSubmission, exportDeletions, reapplyDeletions } from "../src/lib/application/submit.js";
import { exportLists, reapplyLists, checkRestored } from "../src/lib/members/restore.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27", HOST = "https://kicksuiuc.com", AT = "2026-12-16T12:00:00Z", DAY = 86400_000;
const idOf = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const PLAYERS = [{ playerId: "P001", name: "가나다", status: "active" }, { playerId: "P002", name: "라마바", status: "active" }];
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw, before: null, prepare: (sql) => statement(sql),
		async batch(list) {
			const hook = db.before; db.before = null;
			if (hook) await hook();
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}
/** A president, a vice president and a manager; every form open. */
async function setup() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	for (const [k, role] of [["h", "H"], ["v", "V"], ["mm", "MM"]]) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	return db;
}
const COMMON = { english_name: "Test Applicant", email: "secret.applicant@example.com", kakao_id: "kakao_secret_1", major: "Secret Major", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 } };
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] }, self_rated_skill: { choice: "3" }, match_availability: { choice: "four" },
		open_field_availability: { choice: "yes" }, motivation: "Made-up reason.", discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["club"] }, has_camera: { choice: "no" }, motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: "Made-up." },
};
let keyN = 0;
async function apply(db, form = "returning_player", name = { text: "가나다" }) {
	const { rev } = await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first();
	const r = await submitApplication(db, { idempotencyKey: `invite-test-key-${String(++keyN).padStart(10, "0")}`, season: S, form, version: 1, rev, answers: { ...structuredClone(SAMPLE[form]), korean_name: name }, turnstileToken: "pass" },
		{ verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return (await db.prepare("SELECT submission_id AS id FROM submissions WHERE reference = ?1").bind(r.body.reference).first()).id;
}
async function admin(db, as, path, body, { players = PLAYERS, season = S, join = "on" } = {}) {
	const post = body !== undefined;
	const res = await handleRecruitAdmin(new Request(`${HOST}/api/recruit/admin/${path}`, { method: post ? "POST" : "GET", body: post ? JSON.stringify(body) : undefined,
		headers: post ? { Origin: HOST, "X-Kicks-Recruit-Admin": "1", "Content-Type": "application/json" } : {} }), { MEMBERS_DB: db, MEMBER_JOIN: join }, { signedInEmail: () => as && `${as}@example.test`, roleSeason: season, players });
	return [res.status, await res.json()];
}
const look = async (db, id, as = "h") => (await admin(db, as, `invite?season=${S}&id=${id}`))[1];
async function decide(db, id, value, track = "player") {
	const seen = (await admin(db, "h", `selection?season=${S}&id=${id}`))[1].tracks[track].lastRecord;
	assert.equal((await admin(db, "h", "selection", { season: S, id, track, kind: "final", value, seen }))[0], 200);
}
const create = async (db, id, { seen, as = "h", ...opts } = {}) => admin(db, as, "invite/create", { season: S, id, seen: seen === undefined ? (await look(db, id)).invite?.id ?? null : seen }, opts);
const tokenOf = (path) => /^\/my\/#join=([0-9a-f]{48})$/.exec(path)[1];
/** An accepted applicant with a link: { id, token }. */
async function invited(db, form, name) {
	const id = await apply(db, form, name);
	await decide(db, id, "accept");
	const [status, body] = await create(db, id);
	assert.equal(status, 200, JSON.stringify(body));
	return { id, token: tokenOf(body.path) };
}
const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);
const limiter = () => ({ limit: async () => ({ success: true }) });
const env = (db, extra = {}) => ({ MEMBERS_DB: db, GOOGLE_CLIENT_ID: "1234567890-abcdefghijklmnop.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret-value", KICKS_CURRENT_SEASON: S,
	LOGIN_LIMIT: limiter(), JOIN_LIMIT: limiter(), MEMBER_JOIN: "on", ...extra });

/** A browser: keeps its cookies, follows nothing. */
function browser(e) {
	const jar = new Map();
	const b = {
		jar, now: undefined,
		async go(path, { body, headers = {}, deps = {} } = {}) {
			const init = { headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers } };
			if (body !== undefined) Object.assign(init, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: HOST, "Content-Type": "application/json", "X-Kicks-Auth": "1", ...init.headers } });
			const res = await handleAuth(new Request(`${HOST}${path}`, init), e, { now: b.now, players: PLAYERS, ...deps });
			for (const c of res.headers.getSetCookie()) {
				const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
				if (/Max-Age=0$/.test(c)) jar.delete(k); else jar.set(k, v);
			}
			return res;
		},
		press: async (token, opts) => { const r = await b.go("/api/auth/invite", { body: { token }, ...opts }); return [r.status, await r.json()]; },
		/** From Google's page back: where it lands. */
		async back(to, claims, query = {}) {
			const loc = new URL(to);
			assert.equal(loc.hostname, "accounts.google.com");
			const deps = { fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: loc.searchParams.get("nonce"), ...claims }) };
			const res = await b.go(`/auth/callback?${new URLSearchParams({ ...(query.error ? {} : { code: "c" }), state: loc.searchParams.get("state"), ...query })}`, { deps });
			return res.headers.get("Location") ?? res.status;
		},
		async join(token, claims) {
			const [status, body] = await b.press(token);
			return status === 200 ? b.back(body.to, claims) : body.code;
		},
		state: async () => (await b.go("/api/auth/join")).json(),
	};
	return b;
}
const who = (k, extra = {}) => ({ sub: `sub-${k}`, email: `${k}@gmail.com`, ...extra });
const memberOf = (db, k) => db.raw.prepare("SELECT member_id FROM login_identities WHERE sub = ?").get(`sub-${k}`)?.member_id;
/** Nothing in the whole database but the hash, and nothing a link could be read back from. */
function noTrace(db, token) {
	for (const { name } of db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
		assert.equal(JSON.stringify(db.raw.prepare(`SELECT * FROM "${name}"`).all()).includes(token), false, name);
}

test("the whole way: accepted, a link, Google, a member with their player; no request, no name form, no approval", async () => {
	const db = await setup(), id = await apply(db);
	assert.deepEqual(await look(db, id), { ok: true, why: "not_accepted", asking: false, invite: null });
	assert.deepEqual(await create(db, id), [409, { ok: false, code: "not_accepted" }]);
	await decide(db, id, "accept");
	assert.deepEqual(await look(db, id), { ok: true, why: null, asking: false, invite: null });
	const [status, made] = await create(db, id), token = tokenOf(made.path);
	assert.equal(status, 200);
	assert.ok(Math.abs(Date.parse(made.until) - Date.now() - INVITE_DAYS * DAY) < 5000);
	assert.deepEqual((await look(db, id)).invite, { id: made.id, state: "live", until: made.until, usedAt: null, lookFirst: false });
	noTrace(db, token);

	// Opened and pressed as often as they like: nothing is used up, and nothing personal is said.
	const b = browser(env(db));
	assert.deepEqual(await b.state(), { ok: true, state: "signed_out", season: S });
	for (let i = 0; i < 3; i++) {
		const [s, body] = await b.press(token);
		assert.deepEqual([s, Object.keys(body).sort()], [200, ["ok", "to"]]);
		assert.equal(body.to.includes(token), false, "not in the address sent to Google either");
	}
	assert.equal(await b.back((await b.press(token))[1].to, {}, { error: "access_denied" }), `/my/?e=cancelled#join=${token}`, "cancelled at Google: still there to try again");
	assert.equal(count(db, "members"), 3);

	assert.equal(await b.join(token, who("a")), "/my/");
	assert.equal((await b.state()).state, "member");
	assert.equal((await b.state()).name, "가나다");
	assert.equal(b.jar.has(SESSION_COOKIE), true);
	assert.equal(b.jar.has(LOGIN_COOKIE) || b.jar.has(JOIN_COOKIE), false);
	assert.equal(count(db, "join_requests") + count(db, "join_tickets"), 0);
	const m = memberOf(db, "a");
	assert.deepEqual({ ...db.raw.prepare("SELECT display_name, created_by FROM members WHERE member_id = ?").get(m) }, { display_name: "가나다", created_by: idOf("h") });
	assert.deepEqual({ ...db.raw.prepare("SELECT player_id, linked_by FROM member_players WHERE member_id = ?").get(m) }, { player_id: "P001", linked_by: "auto" });
	assert.equal(count(db, "role_grants", "member_id = ?", m), 0);
	assert.equal((await look(db, id)).invite.state, "used");
	assert.deepEqual(db.raw.prepare("SELECT actor, action, target_type, target_id FROM audit_log WHERE action LIKE 'join.%' ORDER BY audit_id").all().map((r) => Object.values(r)),
		[[idOf("h"), "join.invite.create", "application", id], [idOf("h"), "join.invite.use", "member", m]]);
	assert.equal(count(db, "op_guards"), 0);
	noTrace(db, token);

	// Used: nobody else gets in with it, and the president can't make another.
	const other = browser(env(db));
	assert.equal(await other.join(token, who("b")), "invite_dead");
	assert.equal(memberOf(db, "b"), undefined);
	assert.deepEqual(await create(db, id), [409, { ok: false, code: "same_member" }]);
	assert.equal(await browser(env(db)).join("0".repeat(48), who("b")), "invite_dead");
	assert.equal(count(db, "members"), 4);
});

test("only the president makes, sees and cancels one; only for players, this semester", async () => {
	const db = await setup(), id = await apply(db), manager = await apply(db, "new_manager", { text: "사아자" });
	await decide(db, id, "accept");
	await decide(db, manager, "accept", "club");
	for (const as of ["v", "mm"]) for (const [path, body] of [[`invite?season=${S}&id=${id}`], ["invite/create", { season: S, id, seen: null }], ["invite/cancel", { season: S, id, seen: "0".repeat(32) }]])
		assert.deepEqual(await admin(db, as, path, body), [403, { ok: false, code: "no_permission" }], `${as} ${path}`);
	assert.equal((await admin(db, null, "invite/create", { season: S, id, seen: null }))[0], 401);
	assert.deepEqual(await create(db, manager), [409, { ok: false, code: "not_player" }]);
	assert.equal((await look(db, manager)).why, "not_player");
	assert.deepEqual(await create(db, "0".repeat(32), { seen: null }), [404, { ok: false, code: "not_found" }]);
	assert.deepEqual(await admin(db, "h", "invite/create", { season: S, id, seen: null, name: "x" }), [400, { ok: false, code: "bad_request" }]);
	assert.deepEqual(await create(db, id, { seen: "nope" }), [400, { ok: false, code: "bad_request" }]);
	// The semester has moved on: an old application makes nobody.
	await db.run([...setTerm({ memberId: idOf("h"), season: "FA27", status: "active", from: null, by: "setup", at: AT, writeId: wid() }), ...grantRole({ memberId: idOf("h"), season: "FA27", role: "H", by: "setup", at: AT, writeId: wid() })]);
	assert.deepEqual(await create(db, id, { seen: null, season: "FA27" }), [409, { ok: false, code: "other_season" }]);
	assert.equal(count(db, "join_invites"), 0);
	// Nobody can join now: none is made that would wake up later; taking one back still works.
	for (const join of ["off", "preview", null]) {
		assert.deepEqual(await create(db, id, { seen: null, join }), [409, { ok: false, code: "join_closed" }]);
		assert.equal((await admin(db, "h", `invite?season=${S}&id=${id}`, undefined, { join }))[1].why, "join_closed");
	}
	// The league's list can't be read: no link, rather than one that hasn't been looked at.
	assert.deepEqual(await create(db, id, { players: null }), [503, { ok: false, code: "unavailable" }]);
});

test("a link ends by itself: 30 days, another decision, withdrawn, a duplicate, deleted, cancelled, replaced, the semester", async () => {
	const ends = {
		"30 days": async (db, id, b) => { b.now = Date.now() + INVITE_DAYS * DAY + 1000; },
		"not accepted after all": (db, id) => decide(db, id, "reject"),
		"back to waiting, then accepted again": async (db, id) => { await decide(db, id, "waitlist"); await decide(db, id, "accept"); },
		withdrawn: async (db, id) => assert.equal((await admin(db, "h", "withdraw", { season: S, id, channel: "kakao", identityVerified: true }))[0], 200),
		duplicate: async (db, id) => assert.equal((await admin(db, "h", "link", { season: S, duplicateId: id, primaryId: await apply(db), reason: "두 번 냄" }))[0], 200),
		deleted: async (db, id) => { assert.equal(await deleteSubmission(db, id), "deleted"); assert.equal(count(db, "join_invites"), 0); },
		cancelled: async (db, id) => assert.equal((await admin(db, "h", "invite/cancel", { season: S, id, seen: (await look(db, id)).invite.id }))[0], 200),
		replaced: async (db, id) => assert.equal((await create(db, id))[0], 200),
		"the president is one no more": async (db) => {
			await db.run(grantRole({ memberId: idOf("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
			await db.run(revokeRole({ memberId: idOf("h"), season: S, role: "H", by: "setup", reason: "x", at: AT, writeId: wid() }));
		},
		"recovery is needed": async (db) => db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?, ?, ?)").run(AT, idOf("mm"), AT),
	};
	for (const [name, end] of Object.entries(ends)) {
		const db = await setup(), { id, token } = await invited(db), before = browser(env(db)), after = browser(env(db));
		const [, pressed] = await before.press(token); // at Google already when it ends
		await end(db, id, after);
		before.now = after.now;
		assert.equal(await after.join(token, who("a")), "invite_dead", name);
		// (30 days later that attempt's own ten minutes are long over; the browser would have dropped it.)
		assert.equal(await before.back(pressed.to, who("a")), "/my/?e=invite_dead", `${name}: on the way back from Google`);
		assert.equal(before.jar.has(SESSION_COOKIE) || before.jar.has(JOIN_COOKIE), false, "nothing is left in the browser, no request made in their name");
		assert.equal(count(db, "members"), 3, name);
		assert.equal(count(db, "join_requests") + count(db, "join_tickets") + count(db, "op_guards"), 0);
	}
	const db = await setup(), { token } = await invited(db);
	assert.equal(await browser(env(db, { KICKS_CURRENT_SEASON: "FA27" })).join(token, who("a")), "invite_dead");
	const day29 = browser(env(db));
	day29.now = Date.now() + (INVITE_DAYS - 1) * DAY;
	assert.equal(await day29.join(token, who("a")), "/my/", "one day before it ends");
});

test("two at the same moment, and one person twice: one member, everyone else is refused", async () => {
	const db = await setup(), { token } = await invited(db);
	const at = { token, season: S };
	// Both looked while it was unused; the other one's batch goes in first.
	let second;
	db.before = async () => { second = await redeemInvite(db, { ...at, sub: "sub-b", email: "b@gmail.com" }); };
	assert.equal(await redeemInvite(db, { ...at, sub: "sub-a", email: "a@gmail.com" }), "dead");
	assert.equal(second, "joined");
	assert.equal(memberOf(db, "a"), undefined);
	assert.equal(count(db, "members"), 4);
	assert.equal(count(db, "op_guards"), 0);
	// The same person in two tabs: the second finds them known already.
	const db2 = await setup(), two = await invited(db2), same = { token: two.token, season: S, sub: "sub-a", email: "a@gmail.com" };
	db2.before = async () => { second = await redeemInvite(db2, same); };
	assert.equal(await redeemInvite(db2, same), "known");
	assert.equal(second, "joined");
	assert.equal(count(db2, "members"), 4);
});

test("something changes between the look and the batch: the newer state counts", async () => {
	for (const [name, change, answer] of [
		["the decision", (db, id) => decide(db, id, "reject"), "dead"],
		["cancelled", async (db, id) => admin(db, "h", "invite/cancel", { season: S, id, seen: (await look(db, id)).invite.id }), "dead"],
		["the address is someone's now", (db) => db.run(createMember({ memberId: idOf("x"), displayName: "다른 사람", email: "a@gmail.com", season: S, by: "setup", at: AT, writeId: wid() })), "blocked"],
		["the name is a member's now", (db) => db.run(createMember({ memberId: idOf("x"), displayName: "가나다", email: "x@gmail.com", season: S, by: "setup", at: AT, writeId: wid() })), "blocked"],
		["the same name, spaced otherwise", (db) => db.run(createMember({ memberId: idOf("x"), displayName: " 가나다\u3000", email: "x@gmail.com", season: S, by: "setup", at: AT, writeId: wid() })), "blocked"],
	]) {
		const db = await setup(), { id, token } = await invited(db);
		db.before = () => change(db, id);
		assert.equal(await redeemInvite(db, { token, season: S, sub: "sub-a", email: "a@gmail.com" }), answer, name);
		assert.equal(memberOf(db, "a"), undefined, name);
		assert.equal(count(db, "op_guards"), 0);
	}
	// The name corrected meanwhile: the member gets the corrected one.
	const db = await setup(), { id, token } = await invited(db);
	db.before = async () => assert.equal((await admin(db, "h", "correct", { season: S, id, questionId: "korean_name", value: { text: "라마바" }, reason: "오타" }))[0], 200);
	assert.equal(await redeemInvite(db, { token, season: S, sub: "sub-a", email: "a@gmail.com" }), "joined");
	assert.equal(db.raw.prepare("SELECT display_name AS n FROM members WHERE member_id = ?").get(memberOf(db, "a")).n, "라마바");
});

test("the president's screen: an old one changes nothing, and a president who loses the role mid-way writes nothing", async () => {
	const db = await setup(), { id, token } = await invited(db), first = (await look(db, id)).invite.id;
	assert.deepEqual(await create(db, id, { seen: null }), [409, { ok: false, code: "stale" }]);
	assert.deepEqual(await admin(db, "h", "invite/cancel", { season: S, id, seen: "0".repeat(32) }), [409, { ok: false, code: "stale" }]);
	assert.equal((await look(db, id)).invite.id, first);
	// Taken back on another screen: the older one's "새 링크" makes none.
	const other = await invited(db, "returning_player", { text: "라마바" }), was = (await look(db, other.id)).invite.id;
	assert.equal((await admin(db, "h", "invite/cancel", { season: S, id: other.id, seen: was }, { join: "off" }))[0], 200);
	assert.deepEqual(await create(db, other.id, { seen: was }), [409, { ok: false, code: "stale" }]);
	assert.equal(count(db, "join_invites", "submission_id = ?", other.id), 0);
	// Something changes between the look and the batch: refused whole, and the link there before still works.
	for (const change of [() => admin(db, "h", "correct", { season: S, id, questionId: "english_name", value: "Another Name", reason: "오타" }), () => decide(db, id, "waitlist")]) {
		db.before = async () => { await change(); };
		assert.deepEqual(await create(db, id, { seen: first }), [409, { ok: false, code: "stale" }]);
		assert.equal((await look(db, id)).invite.id, first);
	}
	await decide(db, id, "accept");
	assert.deepEqual([count(db, "audit_log", "action LIKE 'join.invite.%'"), count(db, "op_guards")], [3, 0], "a refused write leaves no trace");
	db.before = async () => {
		await db.run(grantRole({ memberId: idOf("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
		await db.run(revokeRole({ memberId: idOf("h"), season: S, role: "H", by: "setup", reason: "x", at: AT, writeId: wid() }));
	};
	assert.deepEqual(await create(db, id, { seen: first }), [409, { ok: false, code: "stale" }]);
	assert.equal(count(db, "join_invites", "invite_id = ?", first), 1);
	assert.equal((await look(db, id, "v")).invite.state, "over", "the next president sees it no longer works");
	const [status, made] = await create(db, id, { as: "v", seen: first });
	assert.equal(status, 200);
	const b = browser(env(db));
	assert.equal(await b.join(token, who("a")), "invite_dead");
	assert.equal(await b.join(tokenOf(made.path), who("a")), "/my/");
	// Used: an old screen's cancel or new link does nothing to it.
	assert.deepEqual(await admin(db, "v", "invite/cancel", { season: S, id, seen: made.id }), [409, { ok: false, code: "stale" }]);
	assert.equal(count(db, "join_invites", "used_at IS NOT NULL"), 1);
});

test("an account the club knows: signed in as ever, nothing about them changes and the link stays unused", async () => {
	const db = await setup(), { id, token } = await invited(db), rights = () => ["members", "member_emails", "member_terms", "role_grants", "assignments", "member_players"].map((t) => db.raw.prepare(`SELECT * FROM ${t}`).all());
	const before = rights(), staff = browser(env(db));
	assert.equal(await staff.join(token, { sub: "sub-h", email: "h@example.test", hd: "example.test" }), "/my/");
	assert.equal((await staff.state()).name, "Test h");
	assert.deepEqual(rights(), before);
	assert.equal((await look(db, id)).invite.state, "live");
	// Registered but not active this semester: told so, and not made active by the link.
	const m = browser(env(db));
	await m.join(token, who("a"));
	await db.run(setTerm({ memberId: memberOf(db, "a"), season: S, status: "inactive", from: "active", by: "setup", at: AT, writeId: wid() }));
	const second = await invited(db, "returning_player", { text: "라마바" }), again = browser(env(db));
	assert.equal(await again.join(second.token, who("a")), "/my/");
	assert.equal((await again.state()).state, "season_pending");
	assert.equal(count(db, "member_terms", "member_id = ? AND status = 'active'", memberOf(db, "a")), 0);
	assert.equal((await look(db, second.id)).invite.state, "live");
});

test("a name or an address a member has: nobody is made, and the president is told beforehand where possible", async () => {
	const db = await setup();
	await db.run(createMember({ memberId: idOf("x"), displayName: "라마바", email: "x@gmail.com", season: S, by: "setup", at: AT, writeId: wid() }));
	const same = await apply(db, "returning_player", { text: "라마바" });
	await decide(db, same, "accept");
	assert.equal((await look(db, same)).why, "same_member");
	assert.deepEqual(await create(db, same), [409, { ok: false, code: "same_member" }]);
	// An address on the staff list that Google can't vouch for: never that staff member, never a second one.
	const { id, token } = await invited(db), b = browser(env(db));
	assert.equal(await b.join(token, { sub: "sub-odd", email: "mm@example.test" }), "/my/?e=invite_blocked");
	assert.equal(memberOf(db, "odd"), undefined);
	assert.equal((await look(db, id)).invite.state, "live", "not used up: the right account still can");
	assert.equal(await b.join(token, who("a")), "/my/");
});

test("asked the long way before: the request goes, no second member, and the president sees it waiting until then", async () => {
	const db = await setup(), { id, token } = await invited(db), b = browser(env(db));
	const start = await b.go("/auth/login?next=/my/");
	await b.back(start.headers.get("Location"), who("a"));
	const form = await b.state();
	assert.equal(form.state, "name");
	assert.equal((await b.go("/api/auth/join", { body: { name: "가나다", form: form.form } })).status, 200);
	assert.equal((await look(db, id)).asking, true);
	assert.equal(await b.join(token, who("a")), "/my/");
	assert.equal((await b.state()).state, "member");
	assert.deepEqual(await listRequests(db, { players: PLAYERS }), []);
	assert.equal(count(db, "members"), 4);
	assert.equal(count(db, "member_players", "unlinked_at IS NULL"), 1, "no request stands in the way of the player link");
});

test("the player: by the ordinary rule; a new player with an existing player's name is left for the president", async () => {
	const db = await setup(), b = browser(env(db));
	// Nobody by that name: no link, no flag; once the league has them, they are linked by themselves.
	const fresh = await invited(db, "new_player", { text: "새로운" });
	assert.equal((await look(db, fresh.id)).invite.lookFirst, false);
	assert.equal(await b.join(fresh.token, who("n")), "/my/");
	const more = [...PLAYERS, { playerId: "P003", name: "새로운", status: "active" }];
	assert.deepEqual(await autoLinkPlayers(db, { players: more }), [{ memberId: memberOf(db, "n"), playerId: "P003" }]);
	// The name of someone who has played: perhaps another person.
	const twin = await invited(db, "new_player", { text: "가나다" });
	assert.equal((await look(db, twin.id)).invite.lookFirst, true);
	assert.equal(await browser(env(db)).join(twin.token, who("t")), "/my/");
	assert.equal(count(db, "member_players", "member_id = ?", memberOf(db, "t")), 0);
	assert.deepEqual(await autoLinkPlayers(db, { players: more }), []);
	const { members } = await readMembers(db, { seasons: [S], players: more });
	assert.deepEqual(members.find((m) => m.memberId === memberOf(db, "t")).match, { playerId: "P001", why: "declined" });
	// Corrected after the link was made, into the name of someone who has played: looked at again.
	// (Not corrected: a league that has entered this very player since doesn't count against them.)
	for (const [value, players, linked] of [["라마바", more, false], ["다른이", null, false], [null, [...more, { playerId: "P004", name: "처음온", status: "active" }], true]]) {
		const d2 = await setup(), x = await invited(d2, "new_player", { text: "처음온" }), e = browser(env(d2));
		if (value) assert.equal((await admin(d2, "h", "correct", { season: S, id: x.id, questionId: "korean_name", value: { text: value }, reason: "오타" }))[0], 200);
		assert.equal((await look(d2, x.id)).invite.lookFirst, false);
		const [, to] = await e.press(x.token), at = new URL(to.to);
		await e.go(`/auth/callback?code=c&state=${at.searchParams.get("state")}`, { deps: { players: players ?? undefined, fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: at.searchParams.get("nonce"), ...who("z") }) } });
		assert.ok(memberOf(d2, "z"));
		await autoLinkPlayers(d2, { players: players ?? [...more, { playerId: "P005", name: "다른이", status: "active" }] });
		assert.equal(count(d2, "member_players", "member_id = ?", memberOf(d2, "z")), linked ? 1 : 0, `${value}`);
	}
	// The league's list can't be read while someone joins: they are a member all the same.
	const late = await invited(db, "returning_player", { text: "라마바" }), c = browser(env(db));
	assert.equal(await c.back((await c.press(late.token))[1].to, who("l")).then(() => c.state()).then((s) => s.state), "member");
	const plain = await setup(), one = await invited(plain), d = browser(env(plain));
	const [, pressed] = await d.press(one.token), to = new URL(pressed.to);
	const res = await d.go(`/auth/callback?code=c&state=${to.searchParams.get("state")}`, { deps: { players: undefined, fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: to.searchParams.get("nonce"), ...who("a") }) } });
	assert.equal(res.headers.get("Location"), "/my/");
	assert.equal((await d.state()).state, "member");
	assert.equal(count(plain, "member_players"), 0);
	assert.equal((await autoLinkPlayers(plain, { players: PLAYERS })).length, 1, "the hourly run links them");
});

test("the name: the latest correction, English without a Korean one, cleaned; none = no link", async () => {
	const db = await setup();
	const eng = await invited(db, "returning_player", { notApplicable: true });
	await browser(env(db)).join(eng.token, who("e"));
	assert.equal(db.raw.prepare("SELECT display_name AS n FROM members WHERE member_id = ?").get(memberOf(db, "e")).n, "Test Applicant");
	const bad = await apply(db, "returning_player", { text: "가나다" });
	await decide(db, bad, "accept");
	db.raw.prepare("UPDATE submissions SET answers_general = json_remove(answers_general, '$.korean_name', '$.english_name') WHERE submission_id = ?").run(bad);
	assert.equal((await look(db, bad)).why, "no_name");
	assert.deepEqual(await create(db, bad), [409, { ok: false, code: "no_name" }]);
});

test("the button: our own page only, one field, its own limit, and only while joining is on", async () => {
	const db = await setup(), { token } = await invited(db), b = browser(env(db));
	assert.equal((await b.go("/api/auth/invite")).status, 405);
	for (const headers of [{ Origin: "https://evil.example" }, { "X-Kicks-Auth": "" }, { "Sec-Fetch-Site": "cross-site" }]) assert.deepEqual(await b.press(token, { headers }), [403, { ok: false, code: "forbidden" }]);
	for (const body of [{ token, name: "x" }, {}, [], "nope", JSON.stringify({ token: "x".repeat(3000) })]) assert.equal((await b.go("/api/auth/invite", { body })).status, 400);
	for (const wrong of ["", null, 5, token.toUpperCase(), token.slice(1), `${token}0`, [token]]) assert.deepEqual(await b.press(wrong), [410, { ok: false, code: "invite_dead" }]);
	assert.equal(b.jar.size, 0);
	assert.deepEqual(await browser(env(db, { JOIN_LIMIT: { limit: async () => ({ success: false }) } })).press(token), [429, { ok: false, code: "rate_limited" }]);
	for (const value of ["off", "preview", undefined]) assert.deepEqual(await browser(env(db, { MEMBER_JOIN: value })).press(token), [404, { ok: false, code: "not_found" }]);
	// Begun while it was on, back once it is shut: nobody is made.
	const [, pressed] = await b.press(token), shut = browser(env(db, { MEMBER_JOIN: "preview" }));
	for (const [k, v] of b.jar) shut.jar.set(k, v);
	assert.equal(await shut.back(pressed.to, who("a")), "/my/");
	assert.equal(memberOf(db, "a"), undefined);
});

test("a link never meets another sign-in: an ordinary one begun after it in the same browser asks as ever", async () => {
	const db = await setup(), { id, token } = await invited(db), b = browser(env(db));
	const [, pressed] = await b.press(token);
	const plain = (await b.go("/auth/login?next=/my/")).headers.get("Location");
	assert.equal(await b.back(pressed.to, who("a")), "/my/?e=bad_request", "the older answer is refused, without the newer one's anything");
	assert.equal(await b.back(plain, who("a")), "/my/");
	assert.equal((await b.state()).state, "name");
	// A staff sign-in with a link slipped into its cookie: not a place a link counts.
	const staff = browser(env(db)), to = new URL((await staff.go("/auth/login")).headers.get("Location"));
	const forged = { ...JSON.parse(Buffer.from(staff.jar.get(LOGIN_COOKIE), "base64url")), i: token };
	staff.jar.set(LOGIN_COOKIE, Buffer.from(JSON.stringify(forged)).toString("base64url"));
	assert.equal(await staff.back(to.href, who("b")), 403);
	assert.equal(memberOf(db, "b"), undefined);
	assert.equal((await look(db, id)).invite.state, "live");
});

test("a database that fails on the way: no half member, nothing of the last person, and the link can be tried again", async () => {
	const db = await setup(), { token } = await invited(db), b = browser(env(db)), batch = db.batch;
	const [, pressed] = await b.press(token);
	db.batch = async (list) => { if (list.length > 10) throw new Error("D1_ERROR: gone"); return batch(list); };
	assert.equal(await b.back(pressed.to, who("a")), `/my/?e=unavailable#join=${token}`);
	db.batch = batch;
	assert.equal(count(db, "members"), 3);
	assert.equal(await b.join(token, who("a")), "/my/");
	assert.equal((await b.state()).state, "member");
});

test("deleted and restored: the link goes with its application, and no unused link of a copy comes back", async () => {
	const db = await setup(), gone = await invited(db), kept = await invited(db, "returning_player", { text: "라마바" }), used = await invited(db, "returning_player", { text: "사아자" });
	await browser(env(db)).join(used.token, who("u"));
	const copy = await setup(); // stands in for an older copy: the same rows
	for (const t of ["form_versions", "submissions", "selection_tracks", "selection_records", "join_invites"]) {
		copy.raw.exec("PRAGMA foreign_keys = OFF");
		for (const row of db.raw.prepare(`SELECT * FROM ${t}`).all()) copy.raw.prepare(`INSERT OR IGNORE INTO ${t} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => "?").join()})`).run(...Object.values(row));
	}
	copy.raw.exec("PRAGMA foreign_keys = ON");
	assert.equal(await deleteSubmission(db, gone.id), "deleted");
	assert.equal(count(db, "join_invites", "submission_id = ?", gone.id), 0);
	const lists = await exportLists(db);
	assert.deepEqual(lists.applications, await exportDeletions(db));
	assert.ok((await checkRestored(copy, lists)).problems.includes("applicationRowsLeft"));
	let k = 0;
	await reapplyLists(copy, lists, { by: idOf("h"), at: AT, newWriteId: () => `r${++k}` });
	const after = await checkRestored(copy, lists);
	assert.equal(after.counts.applicationRowsLeft + after.counts.joinRowsLeft, 0);
	assert.deepEqual(copy.raw.prepare("SELECT submission_id FROM join_invites").all().map((r) => r.submission_id), [used.id], "only the used one, as a record");
	assert.equal(await browser(env(copy)).join(kept.token, who("k")), "invite_dead");
	await reapplyDeletions(copy, lists.applications);
});

test("only hashes, ids, times: what the table can hold", async () => {
	const db = await setup(), { id } = await invited(db);
	assert.deepEqual(Object.keys(db.raw.prepare("SELECT * FROM join_invites").get()), ["submission_id", "invite_id", "token_hash", "season", "record_id", "look_first", "correction_id", "created_at", "created_by", "expires_at", "used_at"]);
	assert.throws(() => db.raw.prepare("UPDATE join_invites SET token_hash = 'x'").run(), /CHECK/);
	assert.throws(() => db.raw.prepare("UPDATE join_invites SET look_first = 2").run(), /CHECK/);
	// createInvite itself asks who it is, not only the route.
	assert.deepEqual(await createInvite(db, { actor: { memberId: idOf("v"), active: true, roles: new Set(["V"]), assignments: [] }, open: true, season: S, roleSeason: S, submissionId: id, players: PLAYERS }), { status: "forbidden" });
});
