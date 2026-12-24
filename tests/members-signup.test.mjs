// Members signing in on /my/ and asking to join (functions/api/auth.js over join.js and
// login.js) against SQLite with every migrations-members file. Google is a stand-in: a fake
// token endpoint whose "ID token" is the claims themselves (the real checks of Google's
// token are in tests/members-login.test.mjs). Made-up people only.
// Run: node --test tests/members-signup.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import worker from "../worker/index.js";
import { handleAuth, JOIN_COOKIE } from "../functions/api/auth.js";
import { handleMembersAdmin } from "../functions/api/members-admin.js";
import { SESSION_COOKIE, LOGIN_COOKIE } from "../src/lib/members/login.js";
import { approveRequest, rejectRequest, MAX_PENDING, TICKET_MINUTES } from "../src/lib/members/join.js";
import { createMember, grantRole } from "../src/lib/members/writes.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27", HOST = "https://kicksuiuc.com", AT = "2026-12-16T12:00:00Z";
const CLIENT_ID = "1234567890-abcdefghijklmnop.apps.googleusercontent.com";
const idOf = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const PLAYERS = [{ playerId: "P001", name: "가나다", status: "active" }];
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return /^\s*(SELECT|WITH)\b/i.test(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw, prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}
/** A president and a manager on the staff list, and the settings with members' sign-in on. */
async function setup() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	for (const [k, role] of [["h", "H"], ["mm", "MM"]]) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	return db;
}
const limiter = (ok = true) => { const keys = []; return { keys, limit: async ({ key }) => { keys.push(key); return { success: ok }; } }; };
const env = (db, extra = {}) => ({ MEMBERS_DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "test-secret-value", KICKS_CURRENT_SEASON: S,
	LOGIN_LIMIT: limiter(), JOIN_LIMIT: limiter(), MEMBER_JOIN: "on", ...extra });
const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);

/** A browser: keeps its cookies, follows nothing. */
function browser(e) {
	const jar = new Map();
	const b = {
		jar, now: undefined,
		async go(path, { body, headers = {}, deps = {} } = {}) {
			const init = { headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers } };
			if (body !== undefined) Object.assign(init, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
				headers: { Origin: HOST, "Content-Type": "application/json", "X-Kicks-Auth": "1", ...init.headers } });
			const res = await handleAuth(new Request(`${HOST}${path}`, init), e, { now: b.now, ...deps });
			for (const c of res.headers.getSetCookie()) {
				assert.match(c, /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
				const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
				if (/Max-Age=0$/.test(c)) jar.delete(k); else jar.set(k, v);
			}
			return res;
		},
		/** From /my/ through Google and back; `claims` is what Google says. Returns where it lands. */
		async signIn(claims, { next = "/my/", change = (q) => q } = {}) {
			const start = await b.go(`/auth/login?next=${encodeURIComponent(next)}`);
			if (start.status !== 302) return start.headers.get("Location") ?? start.status;
			const loc = new URL(start.headers.get("Location"));
			assert.equal(loc.hostname, "accounts.google.com");
			const q = change(new URLSearchParams({ code: "c", state: loc.searchParams.get("state") }));
			const deps = { fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: loc.searchParams.get("nonce"), ...claims }) };
			const res = await b.go(`/auth/callback?${q}`, { deps });
			b.last = res;
			return res.headers.get("Location") ?? res.status;
		},
		state: async () => (await b.go("/api/auth/join")).json(),
		// As the page does: the name, with the id of the form it was typed into (the one now open unless given).
		ask: async (name, { form, ...opts } = {}) => { const r = await b.go("/api/auth/join", { body: { name, form: form ?? (await b.state()).form ?? "none" }, ...opts }); return [r.status, await r.json()]; },
	};
	return b;
}
const who = (k, extra = {}) => ({ sub: `sub-${k}`, email: `${k}@gmail.com`, ...extra });
const ctx = () => ({ actor: { memberId: idOf("h") }, actorEmail: "h@example.test", season: S, players: PLAYERS, now: Date.now() });
const requestId = (db, k) => db.raw.prepare("SELECT request_id FROM join_requests WHERE sub = ?").get(`sub-${k}`)?.request_id;

test("switched off (anything but \"on\"): no state, no request, /my/ is no place to go, the staff sign-in as before", async () => {
	const db = await setup();
	for (const value of ["off", "", undefined, "ON", "true", true]) {
		const e = env(db, { MEMBER_JOIN: value }), b = browser(e);
		assert.equal((await b.go("/api/auth/join")).status, 404);
		assert.equal((await b.go("/api/auth/join", { body: { name: "가나다" } })).status, 404);
		assert.equal(await b.signIn(who("a")), 403, "an unknown account: the staff refusal, no ticket");
		assert.equal(b.jar.has(JOIN_COOKIE), false);
		assert.equal(await b.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" }), "/staff/");
		assert.deepEqual(e.JOIN_LIMIT.keys, []);
	}
	assert.equal(count(db, "join_tickets") + count(db, "join_requests"), 0);
	// Through the live Worker, with the sign-in itself not set up: nothing.
	assert.equal((await worker.fetch(new Request(`${HOST}/api/auth/join`), { MEMBER_JOIN: "on", ASSETS: { fetch() { throw Error("not the static files"); } } })).status, 404);
	// An attempt begun while it was on doesn't count once it is off.
	const on = env(db), b = browser(on);
	const state = new URL((await b.go("/auth/login?next=/my/")).headers.get("Location")).searchParams.get("state");
	const off = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${state}`, { headers: { Cookie: `${LOGIN_COOKIE}=${b.jar.get(LOGIN_COOKIE)}` } }), env(db, { MEMBER_JOIN: "off" }));
	assert.equal(off.status, 400);
});

test("the whole way: sign in, name, waiting, approved, signed in, signed out; no session before approval", async () => {
	const db = await setup(), e = env(db), b = browser(e);
	assert.deepEqual(await b.state(), { ok: true, state: "signed_out", season: S });
	assert.equal(await b.signIn(who("a")), "/my/");
	const open = await b.state();
	assert.match(open.form, /^[0-9a-f]{32}$/);
	assert.deepEqual(open, { ok: true, state: "name", season: S, email: "a@gmail.com", form: open.form });
	assert.equal(b.jar.has(SESSION_COOKIE), false);
	const ticket = b.jar.get(JOIN_COOKIE);
	assert.equal(count(db, "join_tickets", "ticket_hash = ?", ticket), 0, "only its hash is stored");

	assert.deepEqual(await b.ask("   "), [422, { ok: false, code: "invalid_name" }]);
	assert.equal((await b.state()).state, "name", "the ticket is still good");
	assert.deepEqual(await b.ask(" 가나다 "), [200, { ok: true, state: "pending", season: S }]);
	assert.equal(db.raw.prepare("SELECT name FROM join_requests").get().name, "가나다");
	assert.equal((await b.state()).state, "pending");
	assert.equal(b.jar.has(SESSION_COOKIE), false);
	assert.equal(count(db, "login_sessions"), 0);
	assert.deepEqual(await b.ask("다른 이름", { form: open.form }), [409, { ok: false, code: "expired" }], "the ticket was used up");
	assert.equal(count(db, "join_requests"), 1);
	const fresh = browser(e);
	fresh.jar.set(JOIN_COOKIE, ticket);
	assert.equal((await fresh.state()).state, "pending");
	// An answer lost on the way: the same ticket sent again says the same as the first time, or sign in again.
	await b.signIn(who("a"));
	assert.equal((await b.state()).state, "pending", "signing in again shows it still waits");

	assert.equal((await approveRequest(db, { requestId: requestId(db, "a"), playerId: "P001" }, ctx())).status, "approved");
	assert.equal((await b.state()).state, "pending", "until the next sign-in");
	assert.equal((await fresh.state()).state, "signed_out", "the browser that asked: settled, so sign in");
	assert.equal(await b.signIn(who("a")), "/my/");
	const { key, ...stands } = await b.state();
	assert.deepEqual(stands, { ok: true, state: "member", season: S, name: "가나다" });
	assert.match(key, /^[0-9a-f]{16}$/, "stands for the member, not their id");
	assert.equal(b.jar.has(JOIN_COOKIE), false);

	// Not active this semester: known, but nothing opens, with the old session and with a new sign-in.
	db.raw.prepare("UPDATE member_terms SET status = 'inactive' WHERE member_id NOT IN (?, ?)").run(idOf("h"), idOf("mm"));
	assert.deepEqual(await b.state(), { ok: true, state: "season_pending", season: S });
	const again = browser(e);
	await again.signIn(who("a"));
	assert.deepEqual(await again.state(), { ok: true, state: "season_pending", season: S });
	assert.equal(again.jar.has(SESSION_COOKIE), false);
	db.raw.prepare("UPDATE member_terms SET status = 'active'").run();

	assert.equal((await b.go("/auth/logout", { body: "" })).status, 200);
	assert.equal((await b.state()).state, "signed_out");
});

test("refused: the next sign-in opens the name form again", async () => {
	const db = await setup(), b = browser(env(db));
	await b.signIn(who("a"));
	await b.ask("가나다");
	await rejectRequest(db, { requestId: requestId(db, "a") }, ctx());
	await b.signIn(who("a"));
	assert.equal((await b.state()).state, "name");
});

test("staff on the list sign in by the staff rules first; nobody learns who is registered", async () => {
	const db = await setup(), e = env(db);
	const h = browser(e);
	assert.equal(await h.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" }), "/my/");
	assert.equal((await h.state()).state, "member");
	assert.equal(count(db, "audit_log", "action = 'login.link'"), 1);
	// Addresses Google doesn't own, one on the staff list and one not; and another account with a
	// linked staff address: all get the same as a stranger.
	const answers = [];
	for (const claims of [{ sub: "x1", email: "mm@example.test" }, { sub: "x2", email: "nobody@example.test" }, { sub: "x3", email: "h@example.test", hd: "example.test" }]) {
		const b = browser(e), to = await b.signIn(claims);
		const s = await b.state();
		assert.equal(s.email, claims.email);
		answers.push(JSON.stringify([to, s.state, [...b.jar.keys()], (await b.ask("가나다"))[1]]));
	}
	assert.equal(new Set(answers).size, 1);
	assert.equal(count(db, "login_identities"), 1, "no staff account reached");
});

test("another account in the same browser: the session it had ends", async () => {
	const db = await setup(), b = browser(env(db));
	await b.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" });
	const raw = b.jar.get(SESSION_COOKIE);
	await b.signIn(who("a"));
	assert.equal(b.jar.has(SESSION_COOKIE), false);
	assert.equal((await b.state()).state, "name");
	const copy = browser(env(db));
	copy.jar.set(SESSION_COOKIE, raw);
	assert.equal((await copy.state()).state, "signed_out", "a kept copy of the cookie is worth nothing");
});

test("an approved member without a role: every staff API refuses the session", async () => {
	const db = await setup(), e = env(db), b = browser(e);
	await b.signIn(who("a"));
	await b.ask("가나다");
	await approveRequest(db, { requestId: requestId(db, "a"), playerId: null }, ctx());
	await b.signIn(who("a"));
	const Cookie = `${SESSION_COOKIE}=${b.jar.get(SESSION_COOKIE)}`;
	for (const p of ["members", "staff", "operations"]) {
		assert.equal((await handleMembersAdmin(new Request(`${HOST}/api/members/admin/${p}`, { headers: { Cookie } }), e)).status, 403, p);
	}
	for (const p of ["/api/recruit/admin/applications?season=SP27", "/api/finance/me", "/api/league/me"]) {
		const r = await worker.fetch(new Request(`${HOST}${p}`, { headers: { Cookie } }), { ...e, FINANCE_DB: db, LEAGUE_DB: db });
		assert.ok([401, 403].includes(r.status), `${p}: ${r.status}`);
	}
});

test("something wrong on the way: back on /my/ with a code, never the staff page's error", async () => {
	const db = await setup(), e = env(db);
	const b = browser(e);
	assert.equal(await b.signIn(who("a"), { change: (q) => { q.set("error", "access_denied"); return q; } }), "/my/?e=cancelled");
	assert.equal(b.jar.has(LOGIN_COOKIE), false);
	assert.equal(await b.signIn(who("a"), { change: (q) => { q.set("state", `${"x".repeat(43)}.my`); return q; } }), "/my/?e=bad_request");
	assert.equal(await b.signIn(who("a"), { change: (q) => { q.set("state", q.get("state").slice(0, -3)); return q; } }), 400, "not the members' state any more");
	assert.equal(await b.signIn(who("a"), { next: "/staff/", change: (q) => { q.set("state", `${q.get("state")}.my`); return q; } }), "/my/?e=bad_request", "nor can a staff attempt become a member's");
	assert.equal(await b.signIn(who("a", { email_verified: false })), "/my/?e=unverified_email");
	assert.equal(await b.signIn(who("a", { nonce: "other" })), "/my/?e=google_refused");
	// The attempt's cookie is gone (the sign-in page was left open too long).
	assert.equal((await b.go(`/auth/callback?code=c&state=${"x".repeat(43)}.my`)).headers.get("Location"), "/my/?e=expired");
	assert.equal((await b.go(`/auth/callback?code=c&state=${"x".repeat(43)}`)).status, 400, "a staff one keeps its own page");
	assert.equal(count(db, "join_tickets"), 0);
	assert.equal(await browser(env(db, { KICKS_CURRENT_SEASON: undefined })).signIn(who("a")), "/my/?e=unavailable");
	// A staff sign-in is untouched by the switch, and /my/ with anything after it is not a place to go.
	for (const next of ["/staff/", "/my/x", "/my", "//my/", "https://evil.test/my/"]) assert.equal(await browser(e).signIn(who("a"), { next }), 403, next);
	db.batch = async () => { throw new Error("down"); };
	assert.equal(await browser(e).signIn(who("a")), "/my/?e=unavailable");
});

test("a limit of their own: a meeting doesn't use up the staff's, nor the other way round", async () => {
	const db = await setup();
	const e = env(db, { LOGIN_LIMIT: limiter(false) }), b = browser(e);
	assert.equal(await b.signIn(who("a")), "/my/");
	assert.equal((await b.ask("가나다"))[0], 200);
	assert.equal(e.JOIN_LIMIT.keys.length, 3, "start, finish, name");
	assert.equal(e.LOGIN_LIMIT.keys.length, 0);
	assert.equal((await b.go("/auth/login?next=/staff/")).status, 429);
	for (const [JOIN_LIMIT, code, status] of [[limiter(false), "rate_limited", 429], [undefined, "unavailable", 503], [{ limit: async () => { throw new Error("down"); } }, "unavailable", 503]]) {
		const full = browser(env(db, { JOIN_LIMIT }));
		assert.equal(await full.signIn(who("z")), `/my/?e=${code}`);
		assert.deepEqual(await full.ask("가나다"), [status, { ok: false, code }]);
		assert.equal(await full.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" }, { next: "/staff/" }), "/staff/", "staff still get in");
	}
});

test("the name form: our own page only, one field, a small body; expired and full are said so", async () => {
	const db = await setup(), b = browser(env(db));
	await b.signIn(who("a"));
	for (const headers of [{ Origin: "https://evil.test" }, { "X-Kicks-Auth": "0" }, { "Sec-Fetch-Site": "cross-site" }]) assert.equal((await b.ask("가나다", { headers }))[0], 403);
	for (const body of ["", "null", "[]", "{}", '{"name":"가","form":"x","playerId":"P001"}', '{"name":"가"}', `{"name":"${"가".repeat(3000)}","form":"x"}`]) assert.equal((await b.go("/api/auth/join", { body })).status, 400, body.slice(0, 40));
	assert.equal((await b.ask(5))[0], 422);
	assert.equal(count(db, "join_requests"), 0);
	const { form } = await b.state();
	b.now = Date.now() + (TICKET_MINUTES + 1) * 60_000;
	assert.equal((await b.state()).state, "signed_out");
	assert.deepEqual(await b.ask("가나다", { form }), [409, { ok: false, code: "expired" }]);
	b.now = undefined;
	await b.signIn(who("a"));
	const add = db.raw.prepare("INSERT INTO join_requests (request_id, sub, email, name, requested_at) VALUES (?, ?, ?, 'x', ?)");
	for (let i = 0; i < MAX_PENDING; i++) add.run(i.toString(16).padStart(32, "0"), `f${i}`, `f${i}@example.test`, new Date().toISOString().replace(/\.\d+Z/, "Z"));
	assert.deepEqual(await b.ask("가나다"), [503, { ok: false, code: "full" }]);
	// Made-up cookie values open nothing.
	for (const v of ["x".repeat(43), "member", "name", "", "%00"]) { const c = browser(env(db)); c.jar.set(JOIN_COOKIE, v); assert.equal((await c.state()).state, "signed_out", v); }
});

test("two tabs, two accounts: a name typed for the first is never filed under the second", async () => {
	const db = await setup(), b = browser(env(db));
	await b.signIn(who("a"));
	const first = (await b.state()).form;
	await b.signIn(who("b"));
	assert.deepEqual(await b.ask("가나다", { form: first }), [409, { ok: false, code: "changed" }]);
	assert.equal(count(db, "join_requests"), 0);
	const now = await b.state();
	assert.equal(now.email, "b@gmail.com", "the newer form is still good");
	assert.equal((await b.ask("라마바", { form: now.form }))[0], 200);
	assert.deepEqual({ ...db.raw.prepare("SELECT sub, name FROM join_requests").get() }, { sub: "sub-b", name: "라마바" });
});

test("a database that fails at any step of switching accounts: nothing of the last person is left", async () => {
	for (const broken of ["login_identities", "join_requests", "join_tickets", "UPDATE login_sessions"]) {
		const db = await setup(), e = env(db), b = browser(e);
		await b.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" });
		const raw = b.jar.get(SESSION_COOKIE), prepare = db.prepare;
		db.prepare = (sql) => { if (sql.includes(broken)) throw new Error("down"); return prepare(sql); };
		assert.equal(await b.signIn(who("a")), "/my/?e=unavailable", broken);
		db.prepare = prepare;
		assert.deepEqual([...b.jar.keys()], [], broken);
		assert.equal((await b.state()).state, "signed_out");
		if (broken !== "UPDATE login_sessions") {
			const copy = browser(e);
			copy.jar.set(SESSION_COOKIE, raw);
			assert.equal((await copy.state()).state, "signed_out", `${broken}: ended on the server too`);
		}
	}
});

test("a name form left open ends with a staff sign-in and with signing out", async () => {
	const db = await setup(), e = env(db), b = browser(e);
	await b.signIn(who("a"));
	assert.equal(await b.signIn({ sub: "sub-h", email: "h@example.test", hd: "example.test" }, { next: "/staff/" }), "/staff/");
	assert.equal(b.jar.has(JOIN_COOKIE), false);
	await b.signIn(who("a"));
	const ticket = b.jar.get(JOIN_COOKIE);
	assert.equal((await b.go("/auth/logout", { body: "" })).status, 200);
	assert.deepEqual([...b.jar.keys()], []);
	b.jar.set(JOIN_COOKIE, ticket);
	assert.equal((await b.state()).state, "signed_out", "the ticket itself is gone");
});

test("two sign-ins at once: the older answer is refused and leaves the newer one alone", async () => {
	const db = await setup(), e = env(db), b = browser(e);
	const member = new URL((await b.go("/auth/login?next=/my/")).headers.get("Location")).searchParams.get("state");
	await b.go("/auth/login?next=/staff/");
	const newer = b.jar.get(LOGIN_COOKIE), used = e.LOGIN_LIMIT.keys.length;
	assert.equal((await b.go(`/auth/callback?code=c&state=${member}`)).headers.get("Location"), "/my/?e=bad_request");
	assert.equal(b.jar.get(LOGIN_COOKIE), newer);
	assert.equal(e.LOGIN_LIMIT.keys.length, used);
	assert.equal((await b.go(`/auth/callback?error=access_denied&state=${member}`)).headers.get("Location"), "/my/?e=cancelled");
	const full = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${member}`, { headers: { Cookie: `${LOGIN_COOKIE}=${newer}` } }), env(db, { JOIN_LIMIT: limiter(false) }));
	assert.equal(full.headers.get("Location"), "/my/?e=rate_limited");
	assert.deepEqual(full.headers.getSetCookie(), []);
	assert.equal(b.jar.get(LOGIN_COOKIE), newer, "cancelled or over the limit: the same");
	// The other way round, too.
	const staff = new URL((await b.go("/auth/login?next=/staff/")).headers.get("Location")).searchParams.get("state");
	await b.go("/auth/login?next=/my/");
	const mine = b.jar.get(LOGIN_COOKIE);
	assert.equal((await b.go(`/auth/callback?error=access_denied&state=${staff}`)).status, 400);
	assert.equal(b.jar.get(LOGIN_COOKIE), mine);
});

test("a late answer to a name form never touches the browser's cookies", async () => {
	const db = await setup(), b = browser(env(db));
	await b.signIn(who("a"));
	const { form } = await b.state();
	for (const expected of [200, 409]) {
		const res = await b.go("/api/auth/join", { body: { name: "가나다", form } });
		assert.equal(res.status, expected);
		assert.deepEqual(res.headers.getSetCookie(), []);
	}
	assert.equal((await b.state()).state, "pending");
});
