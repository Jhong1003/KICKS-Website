// Own Google sign-in, step 1 (src/lib/members/login.js, functions/api/auth.js,
// migrations-members/0009_login.sql) against SQLite (node:sqlite) with every
// migrations-members file, through a D1 stand-in whose batch() is one transaction.
// Google is a stand-in: the token endpoint is a fake fetch, and ID tokens are signed
// here with a made-up RSA key and checked by the real jose code. Made-up people only.
// Run: node --test tests/members-login.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from "jose";
import worker from "../worker/index.js";
import { handleAuth, isAuthPath } from "../functions/api/auth.js";
import {
	verifyGoogleIdToken, safeNext, readAttempt, memberCan, signedInMember, sha256hex, sameText, openSession,
	SESSION_COOKIE, LOGIN_COOKIE, SESSION_DAYS, SESSION_MAX_DAYS, COOKIE_DAYS, readSession,
} from "../src/lib/members/login.js";
import { createMember, grantRole, revokeRole, removeEmail, addEmail, purgeMember } from "../src/lib/members/writes.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const HOST = "https://kicksuiuc.com";
const AT = "2026-12-16T12:00:00Z";
const CLIENT_ID = "1234567890-abcdefghijklmnop.apps.googleusercontent.com";
const mail = (k) => `${k}@example.test`;
const idOf = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		sql, args,
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw,
		prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}

function empty() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	return wrap(raw);
}

/** Made-up staff: H (president), MM, and an inactive-this-semester V. */
async function staffDb() {
	const db = empty();
	for (const [k, roles, active] of [["h", ["H"], true], ["mm", ["MM"], true], ["old", ["V"], false]]) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
		if (!active) db.raw.prepare("UPDATE member_terms SET status = 'inactive' WHERE member_id = ?").run(idOf(k));
	}
	return db;
}
const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);

// A made-up Google: one RSA key, ID tokens signed here, a fake token endpoint.
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
const keys = createLocalJWKSet({ keys: [jwk] });
async function idToken(claims, { key = privateKey, kid = "test-key", alg = "RS256", iss = "https://accounts.google.com", aud = CLIENT_ID, iat } = {}) {
	const t = new SignJWT({ email_verified: true, hd: "example.test", ...claims }).setProtectedHeader({ alg, kid }).setIssuer(iss).setAudience(aud).setExpirationTime("1h");
	return (iat == null ? t.setIssuedAt() : t.setIssuedAt(iat)).sign(key);
}

const ALWAYS = { async limit() { return { success: true }; } };
function env(db, extra = {}) {
	return { MEMBERS_DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "test-secret-value", KICKS_CURRENT_SEASON: S, LOGIN_LIMIT: ALWAYS, ...extra };
}

/** A Google stand-in: what the next code exchange returns, and what it was asked. */
function google(claimsFor) {
	const calls = [];
	return {
		calls,
		async fetch(url, init) {
			calls.push({ url, body: Object.fromEntries(new URLSearchParams(init.body)) });
			const claims = await claimsFor(calls.at(-1));
			if (!claims) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
			return Response.json({ id_token: typeof claims === "string" ? claims : await idToken(claims) });
		},
		verifyIdToken: (t, aud) => verifyGoogleIdToken(t, aud, keys),
	};
}

const cookiesOf = (res) => res.headers.getSetCookie();
const cookieNamed = (res, name) => cookiesOf(res).find((c) => c.startsWith(`${name}=`));
const valueOf = (c) => c.split(";")[0].split("=").slice(1).join("=");

/** /auth/login, then /auth/callback with Google saying `claims` (the nonce filled in). */
async function signIn(e, claims, { next, g, tamper = (q) => q } = {}) {
	const start = await handleAuth(new Request(`${HOST}/auth/login${next ? `?next=${encodeURIComponent(next)}` : ""}`), e);
	assert.equal(start.status, 302);
	const loc = new URL(start.headers.get("Location"));
	const attempt = valueOf(cookieNamed(start, LOGIN_COOKIE));
	const goog = g ?? google(() => (typeof claims === "function" ? claims(loc) : { nonce: loc.searchParams.get("nonce"), ...claims }));
	const q = tamper(new URLSearchParams({ code: "made-up-code", state: loc.searchParams.get("state") }));
	const res = await handleAuth(new Request(`${HOST}/auth/callback?${q}`, { headers: { Cookie: `${LOGIN_COOKIE}=${attempt}` } }), e, goog);
	const session = cookieNamed(res, SESSION_COOKIE);
	return { res, loc, goog, session: session ? valueOf(session) : null };
}
/**
 * Two openSession calls that both read the database before either writes: each one's
 * reads run now, and its batch runs when the returned function is called.
 */
async function openRace(db, sub, email) {
	let release;
	const gate = new Promise((r) => { release = r; });
	const held = { ...db, batch: async (list) => { await gate; return db.batch(list); } };
	const run = openSession(held, { sub, email, authoritative: true, season: S, sessionHash: await sha256hex(`${sub}-${++n}`), now: Date.now(), writeId: wid() });
	await new Promise((r) => setTimeout(r, 5));
	return () => { release(); return run; };
}
const asCookie = (raw) => ({ Cookie: `${SESSION_COOKIE}=${raw}` });
const me = async (e, raw) => (await handleAuth(new Request(`${HOST}/api/auth/me`, { headers: raw ? asCookie(raw) : {} }), e)).json();

test("off unless client id, secret and database are all set; only on the live hosts over https", async () => {
	const db = await staffDb();
	for (const bad of [{ GOOGLE_CLIENT_ID: undefined }, { GOOGLE_CLIENT_SECRET: undefined }, { GOOGLE_CLIENT_SECRET: "" }, { MEMBERS_DB: undefined }, { GOOGLE_CLIENT_ID: "not-a-client-id" }]) {
		for (const p of ["/auth/login", "/auth/callback", "/api/auth/me"]) {
			assert.equal((await handleAuth(new Request(`${HOST}${p}`), env(db, bad))).status, 404, `${p} ${Object.keys(bad)}`);
		}
	}
	assert.equal((await handleAuth(new Request("https://evil.example/auth/login"), env(db))).status, 404);
	assert.equal((await handleAuth(new Request("https://members-test.kicksuiuc.com/auth/login"), env(db))).status, 404, "the test host only through its own Worker");
	assert.equal((await handleAuth(new Request("http://kicksuiuc.com/auth/login"), env(db))).status, 404);
	assert.equal((await handleAuth(new Request("https://www.kicksuiuc.com/auth/login"), env(db))).status, 302);
	for (const p of ["/auth/login", "/auth/callback", "/auth/logout", "/api/auth/me"]) assert.ok(isAuthPath(p), p);
	for (const p of ["/auth", "/auth/", "/auth/loginx", "/api/auth", "/api/auth/other", "/admin/"]) assert.equal(isAuthPath(p), false, p);
});

test("the live Worker routes the sign-in paths and nothing opens without the settings", async () => {
	const noAssets = { fetch() { throw new Error("must not fall through to the static files"); } };
	const r = await worker.fetch(new Request(`${HOST}/auth/login`), { ASSETS: noAssets });
	assert.equal(r.status, 404);
	assert.equal(r.headers.get("X-Robots-Tag"), "noindex, nofollow");
	const db = await staffDb();
	const ok = await worker.fetch(new Request(`${HOST}/auth/login`), { ASSETS: noAssets, ...env(db) });
	assert.equal((await worker.fetch(new Request(`${HOST}/auth/login`), { ASSETS: noAssets, ...env(db, { LOGIN_LIMIT: undefined }) })).status, 503, "no rate limit binding = no sign-in");
	assert.equal(ok.status, 302);
	assert.match(ok.headers.get("Location"), /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
});

test("starting: Google's page with state, nonce, PKCE S256 and our callback; a short HttpOnly __Host- cookie", async () => {
	const db = await staffDb();
	const res = await handleAuth(new Request(`${HOST}/auth/login?next=/admin/finance/`), env(db));
	const loc = new URL(res.headers.get("Location"));
	assert.equal(loc.origin + loc.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(loc.searchParams.get("client_id"), CLIENT_ID);
	assert.equal(loc.searchParams.get("redirect_uri"), `${HOST}/auth/callback`);
	assert.equal(loc.searchParams.get("response_type"), "code");
	assert.equal(loc.searchParams.get("scope"), "openid email");
	assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
	for (const k of ["state", "nonce", "code_challenge"]) assert.match(loc.searchParams.get(k), /^[A-Za-z0-9_-]{43}$/, k);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
	const c = cookieNamed(res, LOGIN_COOKIE);
	for (const part of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age=600"]) assert.ok(c.includes(part), part);
	assert.doesNotMatch(c, /Domain=/i);
	const attempt = readAttempt(valueOf(c));
	assert.equal(attempt.state, loc.searchParams.get("state"));
	assert.equal(attempt.nonce, loc.searchParams.get("nonce"));
	assert.equal(attempt.next, "/admin/finance/");
	// The verifier never leaves in the URL; the challenge is its SHA-256.
	assert.ok(!loc.search.includes(attempt.verifier));
	const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(attempt.verifier))).toString("base64url");
	assert.equal(loc.searchParams.get("code_challenge"), challenge);
	// Two starts never share state, nonce or verifier.
	const again = readAttempt(valueOf(cookieNamed(await handleAuth(new Request(`${HOST}/auth/login`), env(db)), LOGIN_COOKIE)));
	for (const k of ["state", "nonce", "verifier"]) assert.notEqual(again[k], attempt[k]);
});

test("where to go after signing in: a staff page on this site only", () => {
	for (const ok of ["/staff/", "/staff", "/admin/", "/admin/finance/", "/admin/recruitment/applications"]) assert.equal(safeNext(ok), ok);
	for (const bad of [null, "", "https://evil.example/", "//evil.example/admin/", "/\\evil.example", "/admin/../rate/", "/admin/./x", "/players/", "/staffx",
		"/admin//evil", "javascript:alert(1)", "/admin/%2e%2e/", "/admin/?x=1", "/admin/#x", `/admin/${"a".repeat(300)}`]) {
		assert.equal(safeNext(bad), "/staff/", String(bad));
	}
});

test("a first sign-in links the Google account to the staff address, opens a session and lands on `next`", async () => {
	const db = await staffDb();
	const e = env(db);
	const { res, session, goog } = await signIn(e, { sub: "1001", email: "H@Example.test" }, { next: "/admin/recruitment/" });
	assert.equal(res.status, 303);
	assert.equal(res.headers.get("Location"), "/admin/recruitment/");
	assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
	const sc = cookieNamed(res, SESSION_COOKIE);
	for (const part of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", `Max-Age=${COOKIE_DAYS * 86400}`]) assert.ok(sc.includes(part), part);
	assert.match(cookieNamed(res, LOGIN_COOKIE), /Max-Age=0/, "the attempt cookie is cleared");
	// The token request: our code, the PKCE verifier, the secret, the same callback.
	const call = goog.calls[0];
	assert.equal(call.url, "https://oauth2.googleapis.com/token");
	assert.equal(call.body.grant_type, "authorization_code");
	assert.equal(call.body.code, "made-up-code");
	assert.equal(call.body.client_secret, "test-secret-value");
	assert.equal(call.body.redirect_uri, `${HOST}/auth/callback`);
	assert.match(call.body.code_verifier, /^[A-Za-z0-9_-]{43}$/);
	// Stored: the link (no address), the session by its hash only, one ids-only audit row.
	assert.deepEqual({ ...db.raw.prepare("SELECT sub, member_id FROM login_identities").get() }, { sub: "1001", member_id: idOf("h") });
	assert.equal(count(db, "login_sessions"), 1);
	assert.equal(count(db, "login_sessions", "session_hash = ?", await sha256hex(session)), 1);
	assert.equal(count(db, "login_sessions", "session_hash = ?", session), 0, "the cookie value itself is never stored");
	assert.deepEqual({ ...db.raw.prepare("SELECT actor, action, target_type, target_id FROM audit_log WHERE action LIKE 'login.%'").get() },
		{ actor: idOf("h"), action: "login.link", target_type: "member", target_id: idOf("h") });
	const dump = JSON.stringify(db.raw.prepare("SELECT * FROM login_identities").all()) + JSON.stringify(db.raw.prepare("SELECT * FROM login_sessions").all());
	assert.doesNotMatch(dump, /example\.test/i, "no address in the sign-in tables");
	// The session works: who, with this semester's roles.
	assert.deepEqual(await me(e, session), { ok: true, signedIn: true, memberId: idOf("h"), name: "Test h", season: S, active: true, roles: ["H"] });
	// Default landing page.
	assert.equal((await signIn(e, { sub: "1002", email: mail("mm") })).res.headers.get("Location"), "/staff/");
});

test("later sign-ins are by Google account id, even if the address Google sends changed", async () => {
	const db = await staffDb();
	const e = env(db);
	await signIn(e, { sub: "2001", email: mail("mm") });
	const again = await signIn(e, { sub: "2001", email: "renamed@example.test" });
	assert.equal(again.res.status, 303);
	assert.equal((await me(e, again.session)).memberId, idOf("mm"));
	assert.equal(count(db, "audit_log", "action LIKE 'login.%'"), 1, "linking is audited once, not every sign-in");
	assert.equal(count(db, "login_identities"), 1);
});

test("refused: not on the staff list, unverified address, address linked to another account", async () => {
	const db = await staffDb();
	const e = env(db);
	for (const [claims, code] of [
		[{ sub: "3001", email: "stranger@example.test" }, "not_staff"],
		[{ sub: "3002", email: mail("h"), email_verified: false }, "unverified_email"],
		[{ sub: "3003", email: mail("h"), email_verified: "true" }, "unverified_email"],
		[{ sub: "3004" }, "unverified_email"],
	]) {
		const { res, session } = await signIn(e, claims);
		assert.equal(res.status, 403, code);
		assert.equal(session, null);
		assert.match(await res.text(), new RegExp(code === "not_staff" ? "운영진 명단에 없는" : "이메일 확인이 안 된"));
	}
	assert.equal(count(db, "login_identities"), 0);
	assert.equal(count(db, "login_sessions"), 0);
	await signIn(e, { sub: "3010", email: mail("h") });
	const other = await signIn(e, { sub: "3011", email: mail("h") });
	assert.equal(other.res.status, 403);
	assert.match(await other.res.text(), /다른 구글 계정과 연결/);
	assert.equal(count(db, "login_identities"), 1);
});

test("refused: every broken step of the Google answer", async () => {
	const db = await staffDb();
	const e = env(db);
	const good = (loc) => ({ sub: "4001", email: mail("h"), nonce: loc.searchParams.get("nonce") });
	const signedWith = (opts, extra = {}) => async (loc) => idToken({ ...good(loc), ...extra }, opts);
	const other = await generateKeyPair("RS256");
	const cases = {
		"wrong nonce": async (loc) => idToken({ ...good(loc), nonce: "x".repeat(43) }),
		"no nonce": async () => idToken({ sub: "4001", email: mail("h") }),
		"other key": signedWith({ key: other.privateKey }),
		"unknown kid": signedWith({ kid: "other" }),
		"wrong issuer": signedWith({ iss: "https://evil.example" }),
		"wrong audience": signedWith({ aud: "999-other.apps.googleusercontent.com" }),
		"wrong azp": signedWith({}, { azp: "999-other.apps.googleusercontent.com" }),
		"too old": signedWith({ iat: Math.floor(Date.now() / 1000) - 3600 }),
		"bad sub": signedWith({}, { sub: "a b" }),
		"no exp": async (loc) => new SignJWT({ email_verified: true, hd: "example.test", ...good(loc) }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuer("https://accounts.google.com").setAudience(CLIENT_ID).setIssuedAt().sign(privateKey),
		"expired, recently issued": async (loc) => new SignJWT({ email_verified: true, hd: "example.test", ...good(loc) }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuer("https://accounts.google.com").setAudience(CLIENT_ID).setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) - 120).sign(privateKey),
		"no sub": async (loc) => { const { sub, ...rest } = good(loc); return new SignJWT({ email_verified: true, ...rest }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuer("https://accounts.google.com").setAudience(CLIENT_ID).setIssuedAt().setExpirationTime("1h").sign(privateKey); },
		"not a token": async () => "not.a.token",
		"token endpoint refused": async () => null,
	};
	for (const [name, make] of Object.entries(cases)) {
		const start = await handleAuth(new Request(`${HOST}/auth/login`), e);
		const loc = new URL(start.headers.get("Location"));
		const attempt = valueOf(cookieNamed(start, LOGIN_COOKIE));
		const g = google(async () => null);
		g.fetch = async () => {
			const tok = await make(loc);
			return tok == null ? new Response("{}", { status: 400 }) : Response.json({ id_token: tok });
		};
		const r = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${loc.searchParams.get("state")}`, { headers: { Cookie: `${LOGIN_COOKIE}=${attempt}` } }), e, g);
		assert.equal(r.status, 403, name);
		assert.equal(cookieNamed(r, SESSION_COOKIE), undefined, name);
	}
	assert.equal(count(db, "login_sessions"), 0);
	// A good one after all of that still works (nothing was half-written).
	assert.equal((await signIn(e, { sub: "4001", email: mail("h") })).res.status, 303);
});

test("refused: missing or forged attempt cookie, other state, cancelled at Google", async () => {
	const db = await staffDb();
	const e = env(db);
	const g = google((call) => ({ sub: "5001", email: mail("h") }));
	const start = await handleAuth(new Request(`${HOST}/auth/login`), e);
	const loc = new URL(start.headers.get("Location"));
	const attempt = valueOf(cookieNamed(start, LOGIN_COOKIE));
	const cb = (q, cookie) => handleAuth(new Request(`${HOST}/auth/callback?${q}`, { headers: cookie ? { Cookie: cookie } : {} }), e, g);
	const state = loc.searchParams.get("state");
	assert.match(await (await cb(`code=c&state=${state}`)).text(), /시간이 지났어요/, "no cookie");
	assert.match(await (await cb(`code=c&state=${state}`, `${LOGIN_COOKIE}=garbage`)).text(), /시간이 지났어요/);
	assert.match(await (await cb(`code=c&state=${"A".repeat(43)}`, `${LOGIN_COOKIE}=${attempt}`)).text(), /잘못된 요청/);
	assert.match(await (await cb("code=c", `${LOGIN_COOKIE}=${attempt}`)).text(), /잘못된 요청/);
	assert.match(await (await cb(`error=access_denied&state=${state}`, `${LOGIN_COOKIE}=${attempt}`)).text(), /취소/);
	assert.match(await (await cb(`state=${state}`, `${LOGIN_COOKIE}=${attempt}`)).text(), /잘못된 요청/, "no code");
	assert.equal(g.calls.length, 0, "Google's token endpoint is never called for a bad attempt");
	// The attacker's own attempt cookie can't be paired with the victim's state (login CSRF).
	const mine = valueOf(cookieNamed(await handleAuth(new Request(`${HOST}/auth/login`), e), LOGIN_COOKIE));
	assert.match(await (await cb(`code=c&state=${state}`, `${LOGIN_COOKIE}=${mine}`)).text(), /잘못된 요청/);
	assert.equal(count(db, "login_sessions"), 0);
	// Wrong methods.
	assert.equal((await handleAuth(new Request(`${HOST}/auth/login`, { method: "POST" }), e)).status, 405);
	assert.equal((await handleAuth(new Request(`${HOST}/auth/logout`), e)).status, 405);
});

test("a session stops counting at once: address removed, member purged, expired, signed out; forged cookies never count", async () => {
	const db = await staffDb();
	const e = env(db);
	const a = (await signIn(e, { sub: "6001", email: mail("mm") })).session;
	assert.equal((await me(e, a)).signedIn, true);
	// Address removed → no longer signed in.
	await db.run(removeEmail({ memberId: idOf("mm"), email: mail("mm"), season: S, by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await me(e, a)).signedIn, false);
	// A new address for the same person: the same Google account moves over (audited as a relink).
	assert.equal(count(db, "login_sessions", "ended_at IS NOT NULL"), 1, "removing the address ended its session");
	// A new address for the same person: the same Google account moves over (audited as a
	// relink), and nothing from before comes back — the old address re-added included.
	await db.run(addEmail({ memberId: idOf("mm"), email: "mm2@example.test", by: idOf("h"), at: AT, writeId: wid() }));
	const b = (await signIn(e, { sub: "6001", email: "mm2@example.test" })).session;
	assert.equal((await me(e, b)).memberId, idOf("mm"));
	assert.equal(count(db, "audit_log", "action = 'login.relink'"), 1);
	assert.equal((await me(e, a)).signedIn, false, "an old cookie never counts again through a moved link");
	await db.run(removeEmail({ memberId: idOf("mm"), email: "mm2@example.test", season: S, by: idOf("h"), at: AT, writeId: wid() }));
	await db.run(addEmail({ memberId: idOf("mm"), email: mail("mm"), by: idOf("h"), at: AT, writeId: wid() }));
	// Two sign-ins racing on the same move: the second finds the link already moved and
	// adds its own session without ending the first one's.
	const [r1, r2] = [await openRace(db, "6001", mail("mm")), await openRace(db, "6001", mail("mm"))];
	const raced = await Promise.all([r1(), r2()]);
	assert.deepEqual(raced.map((r) => r.ok), [true, true]);
	assert.equal(count(db, "login_sessions", "sub = '6001' AND ended_at IS NULL"), 2, "neither racing session ended the other");
	assert.equal(count(db, "audit_log", "action = 'login.relink'"), 2, "the move is audited once more, not twice");
	const c = (await signIn(e, { sub: "6001", email: mail("mm") })).session;
	assert.equal((await me(e, c)).signedIn, true);
	for (const old of [a, b]) assert.equal((await me(e, old)).signedIn, false);
	// Purge: the link and every session go with the address rows; the purge itself goes through.
	await db.run(purgeMember({ memberId: idOf("mm"), reasonCode: "request", season: S, by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal(count(db, "login_identities"), 0);
	assert.equal(count(db, "login_sessions"), 0);
	assert.equal((await me(e, b)).signedIn, false);
	// Expiry.
	const h = (await signIn(e, { sub: "6002", email: mail("h") })).session;
	const later = Date.now() + (SESSION_DAYS + 1) * 86400_000;
	assert.equal((await (await handleAuth(new Request(`${HOST}/api/auth/me`, { headers: asCookie(h) }), e, { now: later })).json()).signedIn, false);
	// Forged or other cookies, Access headers, queries: never signed in.
	for (const headers of [
		{ Cookie: `${SESSION_COOKIE}=${"A".repeat(43)}` }, { Cookie: `${SESSION_COOKIE}=${await sha256hex(h)}` }, { Cookie: `kicks-session=${h}` },
		{ Cookie: `${SESSION_COOKIE}=${h}x` }, { "Cf-Access-Authenticated-User-Email": mail("h") }, { Authorization: `Bearer ${h}` },
	]) {
		assert.equal((await (await handleAuth(new Request(`${HOST}/api/auth/me?session=${h}`, { headers }), e)).json()).signedIn, false, JSON.stringify(headers));
	}
	// Sign out: same origin and the header only; then the session is over for good.
	const out = (headers) => handleAuth(new Request(`${HOST}/auth/logout`, { method: "POST", headers: { ...asCookie(h), ...headers } }), e);
	assert.equal((await out({})).status, 403);
	assert.equal((await out({ Origin: "https://evil.example", "X-Kicks-Auth": "1" })).status, 403);
	assert.equal((await out({ Origin: HOST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "cross-site" })).status, 403);
	assert.equal((await me(e, h)).signedIn, true, "a refused sign-out changes nothing");
	const ok = await out({ Origin: HOST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "same-origin" });
	assert.equal(ok.status, 200);
	assert.match(cookieNamed(ok, SESSION_COOKIE), /Max-Age=0/);
	assert.equal((await me(e, h)).signedIn, false);
	assert.equal(count(db, "login_sessions", "ended_at IS NOT NULL"), 1);
	assert.equal((await out({ Origin: HOST, "X-Kicks-Auth": "1" })).status, 200, "signing out twice is fine");
});

test("the one permission check: roles of the server's semester, re-read every time", async () => {
	const db = await staffDb();
	const e = env(db);
	const h = (await signIn(e, { sub: "7001", email: mail("h") })).session;
	const mm = (await signIn(e, { sub: "7002", email: mail("mm") })).session;
	const oldTry = await signIn(e, { sub: "7003", email: mail("old") });
	assert.equal(oldTry.res.status, 403, "not active this semester: no session");
	assert.equal(oldTry.session, null);
	assert.equal(count(db, "login_identities", "sub = '7003'"), 0, "nor a link that would block the address later");
	assert.equal(count(db, "audit_log", "action LIKE 'login.%' AND actor = ?", idOf("old")), 0);
	db.raw.prepare("UPDATE member_terms SET status = 'active' WHERE member_id = ?").run(idOf("old"));
	const old = (await signIn(e, { sub: "7003", email: mail("old") })).session;
	db.raw.prepare("UPDATE member_terms SET status = 'inactive' WHERE member_id = ?").run(idOf("old"));
	const can = (raw, action, extra = {}) => memberCan(new Request(`${HOST}/x`, { headers: raw ? asCookie(raw) : {} }), { ...e, ...extra }, action);
	assert.deepEqual(await can(h, "members.ops"), { allow: true, status: "ok", via: "role", memberId: idOf("h") });
	assert.equal((await can(mm, "members.ops")).status, "no_permission");
	assert.equal((await can(mm, "applications.answers.read")).allow, true);
	assert.equal((await can(old, "applications.answers.read")).status, "inactive", "made inactive after signing in: refused on the next request");
	assert.equal((await can(null, "applications.answers.read")).status, "sign_in");
	assert.equal((await can(h, "no.such.action")).status, "unknown_action");
	assert.equal((await can(h, "members.ops", { KICKS_CURRENT_SEASON: "FA27" })).status, "inactive", "another semester: no rows, no rights");
	assert.equal((await can(h, "members.ops", { KICKS_CURRENT_SEASON: undefined })).status, "unavailable");
	await db.run(grantRole({ memberId: idOf("mm"), season: S, role: "V", by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await can(mm, "recruitment.window.manage")).allow, true, "a role given now counts on the next request");
	await db.run(revokeRole({ memberId: idOf("mm"), season: S, role: "V", by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await can(mm, "recruitment.window.manage")).allow, false, "a role taken back stops at once, same session");
	assert.equal((await signedInMember(new Request(`${HOST}/x`, { headers: asCookie(mm) }), e)).memberId, idOf("mm"));
});

test("rate limit on starting and finishing a sign-in: 429 when over, 503 when the limiter fails", async () => {
	const db = await staffDb();
	const keys = [];
	const over = { async limit({ key }) { keys.push(key); return { success: false }; } };
	const req = (p) => new Request(`${HOST}${p}`, { headers: { "CF-Connecting-IP": "203.0.113.9" } });
	for (const p of ["/auth/login", "/auth/callback?code=c&state=s"]) assert.equal((await handleAuth(req(p), env(db, { LOGIN_LIMIT: over }))).status, 429, p);
	assert.deepEqual(keys, ["203.0.113.9", "203.0.113.9"]);
	for (const broken of [{ async limit() { throw new Error("down"); } }, { limit: "nope" }, { async limit() { return {}; } }]) {
		const s = (await handleAuth(req("/auth/login"), env(db, { LOGIN_LIMIT: broken }))).status;
		assert.ok(s === 503 || s === 429, `a failing limiter never lets it through (${s})`);
	}
	keys.length = 0;
	await handleAuth(req("/api/auth/me"), env(db, { LOGIN_LIMIT: over }));
	assert.deepEqual(keys, [], "me and logout aren't counted");
});

test("first link only where Google vouches for the address today: Gmail, or the address's own Workspace", async () => {
	const db = await staffDb();
	const e = env(db);
	for (const [claims, ok] of [
		[{ sub: "8000", email: "stranger@elsewhere.test", hd: undefined }, false],
		[{ sub: "8001", email: mail("h"), hd: undefined }, false],
		[{ sub: "8002", email: mail("h"), hd: "other.test" }, false],
		[{ sub: "8003", email: mail("h"), hd: "EXAMPLE.test" }, true],
	]) {
		const { res } = await signIn(e, claims);
		assert.equal(res.status, ok ? 303 : 403, JSON.stringify(claims));
		if (!ok) assert.match(await res.text(), /Gmail/, "the same answer whether or not the address is on the roster");
	}
	// Once linked, later sign-ins go by the account id, Workspace or not.
	assert.equal((await signIn(e, { sub: "8003", email: mail("h"), hd: undefined })).res.status, 303);
	// Gmail.
	await db.run(createMember({ memberId: idOf("g"), displayName: "Test g", email: "someone.test@gmail.com", season: S, by: "setup", at: AT, writeId: wid() }));
	assert.equal((await signIn(e, { sub: "8004", email: "Someone.Test@Gmail.com", hd: undefined })).res.status, 303);
});

test("sign-out never claims success when the database didn't take it", async () => {
	const db = await staffDb();
	const e = env(db);
	const h = (await signIn(e, { sub: "9001", email: mail("h") })).session;
	const broken = { ...db, prepare: (sql) => (/^UPDATE login_sessions/.test(sql) ? { bind: () => ({ run: async () => { throw new Error("down"); } }) } : db.prepare(sql)) };
	const req = () => new Request(`${HOST}/auth/logout`, { method: "POST", headers: { ...asCookie(h), Origin: HOST, "X-Kicks-Auth": "1" } });
	const r = await handleAuth(req(), env(broken));
	assert.equal(r.status, 503);
	assert.equal(cookieNamed(r, SESSION_COOKIE), undefined, "the cookie stays when the session wasn't ended");
	assert.equal((await handleAuth(req(), e)).status, 200);
	assert.equal(count(db, "login_sessions", "ended_at IS NULL"), 0);
});

test("small helpers", () => {
	assert.equal(sameText("abc", "abc"), true);
	for (const [a, b] of [["abc", "abd"], ["abc", "ab"], [null, "a"], ["a", undefined]]) assert.equal(sameText(a, b), false);
	assert.equal(readAttempt(null), null);
	assert.equal(readAttempt("!!!"), null);
	assert.equal(readAttempt(Buffer.from(JSON.stringify({ s: "x", n: "y", v: "z" })).toString("base64url")), null);
});

// ---- Step 2: the staff and recruiting APIs take the Google session ----

import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { seedRecruitment } from "../src/lib/application/definition.js";

test("staff and recruiting APIs: a Google session signs in (no Access token), roles still decide", async () => {
	const db = await staffDb();
	await seedRecruitment(db, S);
	const e = env(db, { STAFF_ACCESS_AUD: "staff-aud", RECRUIT_ACCESS_AUD: "recruit-aud", ACCESS_TEAM_DOMAIN: "https://team.example.test" });
	const h = (await signIn(e, { sub: "a001", email: mail("h") })).session;
	const mm = (await signIn(e, { sub: "a002", email: mail("mm") })).session;
	const get = (handler, path, raw, extra = {}) => handler(new Request(`${HOST}${path}`, { headers: { ...(raw ? asCookie(raw) : {}), "Sec-Fetch-Site": "same-origin" } }), { ...e, ...extra });
	// President: the staff screen and the recruiting screen open.
	const me1 = await get(handleMembersAdmin, "/api/members/admin/me", h);
	assert.equal(me1.status, 200);
	assert.equal((await me1.json()).memberId, idOf("h"));
	assert.equal((await get(handleRecruitAdmin, "/api/recruit/admin/me?season=SP27", h)).status, 200);
	// A match manager: recruiting yes (staff), staff operations no (president only).
	assert.equal((await get(handleRecruitAdmin, "/api/recruit/admin/me?season=SP27", mm)).status, 200);
	assert.equal((await get(handleMembersAdmin, "/api/members/admin/me", mm)).status, 403);
	// No session and no Access token; a forged cookie: signed out.
	for (const raw of [null, "A".repeat(43)]) {
		assert.equal((await get(handleMembersAdmin, "/api/members/admin/me", raw)).status, 401);
		assert.equal((await get(handleRecruitAdmin, "/api/recruit/admin/me?season=SP27", raw)).status, 401);
	}
	// Sign-in switched off (secret removed): every session stops counting at once.
	assert.equal((await get(handleMembersAdmin, "/api/members/admin/me", h, { GOOGLE_CLIENT_SECRET: undefined })).status, 401);
	assert.equal((await get(handleRecruitAdmin, "/api/recruit/admin/me?season=SP27", h, { GOOGLE_CLIENT_ID: undefined })).status, 401);
	// The recovery address check stays Access-only: a session is not an address proof there.
	assert.equal((await get(handleWhoami, "/api/recruit/admin/whoami", h)).status, 401);
	// Address removed: out on the next request.
	await db.run(removeEmail({ memberId: idOf("mm"), email: mail("mm"), season: S, by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await get(handleRecruitAdmin, "/api/recruit/admin/me?season=SP27", mm)).status, 401);
	// Signed out: out.
	await handleAuth(new Request(`${HOST}/auth/logout`, { method: "POST", headers: { ...asCookie(h), Origin: HOST, "X-Kicks-Auth": "1" } }), e);
	assert.equal((await get(handleMembersAdmin, "/api/members/admin/me", h)).status, 401);
});

test("staff API writes through a session: same-origin rules unchanged, the session's address is the one checked", async () => {
	const db = await staffDb();
	const e = env(db);
	const h = (await signIn(e, { sub: "b001", email: mail("h") })).session;
	const post = (body, headers = {}) => handleMembersAdmin(new Request(`${HOST}/api/members/admin/op`, {
		method: "POST", body: JSON.stringify(body),
		headers: { ...asCookie(h), "Content-Type": "application/json", Origin: HOST, "X-Kicks-Members-Admin": "1", "Sec-Fetch-Site": "same-origin", ...headers },
	}), e);
	// A cross-site or header-less POST is refused before anything is read, session or not.
	assert.equal((await post({}, { Origin: "https://evil.example" })).status, 403);
	assert.equal((await post({}, { "X-Kicks-Members-Admin": "0" })).status, 403);
	assert.equal((await post({}, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	// signin-check records the address row the session came through (only while recovery is needed).
	const check = await handleMembersAdmin(new Request(`${HOST}/api/members/admin/signin-check`, {
		method: "POST", body: "{}",
		headers: { ...asCookie(h), "Content-Type": "application/json", Origin: HOST, "X-Kicks-Members-Admin": "1" },
	}), e);
	assert.equal(check.status, 200);
	assert.equal((await check.json()).recorded, false, "nothing to record while no recovery is needed");
});

test("a failed session lookup never falls back to an Access sign-in; the loaded member must be the session's", async () => {
	const db = await staffDb();
	await seedRecruitment(db, S);
	const e = env(db);
	const mm = (await signIn(e, { sub: "c001", email: mail("mm") })).session;
	// The session table can't be read; the same browser also carries the president's Access token.
	const broken = { ...db, prepare: (sql) => (/FROM login_sessions s/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("down"); } }) } : db.prepare(sql)) };
	const asPresident = async () => mail("h");
	const req = (path) => new Request(`${HOST}${path}`, { headers: { ...asCookie(mm), "Sec-Fetch-Site": "same-origin" } });
	assert.equal((await handleMembersAdmin(req("/api/members/admin/me"), env(broken), { signedInEmail: asPresident })).status, 503);
	assert.equal((await handleRecruitAdmin(req("/api/recruit/admin/me?season=SP27"), env(broken), { signedInEmail: asPresident })).status, 503);
	assert.equal((await memberCan(req("/x"), env(broken), "members.ops")).status, "lookup_failed");
	assert.equal((await handleAuth(req("/api/auth/me"), env(broken))).status, 503);
	// With the lookup working, the session (match manager) wins over the Access token.
	assert.equal((await handleMembersAdmin(req("/api/members/admin/me"), e, { signedInEmail: asPresident })).status, 403);
	// The address is handed to someone else between the session lookup and the role lookup
	// (here: the role lookup answers with the president): refused, never run as them.
	const swapped = { ...db, prepare: (sql) => (/JOIN members m ON m.member_id = e.member_id\s+WHERE e.email = \?1 AND e.removed_at IS NULL/.test(sql) && !/purged_at IS NULL/.test(sql)
		? { bind: () => ({ all: async () => ({ results: [{ member_id: idOf("h"), purged_at: null }] }) }) } : db.prepare(sql)) };
	assert.equal((await handleMembersAdmin(req("/api/members/admin/me"), env(swapped))).status, 401);
	assert.equal((await handleRecruitAdmin(req("/api/recruit/admin/me?season=SP27"), env(swapped))).status, 401);
	// The member loaded by the session's address must be the session's own member.
	const { sameMember } = await import("../src/lib/members/login.js");
	assert.equal(sameMember({ memberId: idOf("mm") }, { memberId: idOf("mm") }), true);
	assert.equal(sameMember({ memberId: idOf("mm") }, { memberId: idOf("h") }), false);
	assert.equal(sameMember({ memberId: idOf("mm") }, null), false);
	assert.equal(sameMember({ memberId: null }, { memberId: idOf("h") }), true, "Access sign-in: no session member to compare");
});

// ---- Finance through a Google session: 회장 / 부회장 / 재무장 only, void the president's ----

function financeStandIn() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	const dir = new URL("../migrations-finance/", import.meta.url);
	for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(f, dir), "utf8"));
	// A people row for the president's address: the session path must not read it.
	raw.exec(`INSERT INTO people (email, name, role, added_at) VALUES ('${mail("mm")}', 'listed', 'president', 'x')`);
	return wrap(raw);
}

test("finance with a Google session: rights from this semester's roles, the people list ignored", async () => {
	const db = await staffDb();
	for (const [k, role] of [["v", "V"], ["tr", "TR"]]) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	const fin = financeStandIn();
	const e = env(db, { FINANCE_DB: fin, RECEIPTS: { async get() { return null; } }, ASSETS: { fetch() { throw new Error("no assets"); } } });
	const raw = {};
	for (const k of ["h", "v", "tr", "mm"]) raw[k] = (await signIn(e, { sub: `f-${k}`, email: mail(k) })).session;
	const call = (k, path, body) => worker.fetch(new Request(`${HOST}/api/finance/${path}`, body
		? { method: "POST", body: JSON.stringify(body), headers: { ...asCookie(raw[k]), Origin: HOST, "X-Kicks-Finance": "1", "Content-Type": "application/json" } }
		: { headers: asCookie(raw[k]) }), e);
	const me = async (k) => { const r = await call(k, "me"); return { status: r.status, body: await r.json() }; };
	assert.deepEqual({ ...(await me("h")).body, books: undefined }, { email: mail("h"), name: "Test h", role: "president", title: "회장", books: undefined });
	assert.equal((await me("v")).body.role, "treasurer");
	assert.equal((await me("v")).body.title, "부회장");
	assert.equal((await me("tr")).body.title, "재무장");
	assert.equal((await me("mm")).status, 403, "a match manager has no finance access, whatever the people list says");
	// The books record the session's own address; void is the president's alone.
	const made = await call("tr", "book/create", { book: "SP27", defaultDues: 3000, accounts: [{ name: "개인 계좌", opening: 100000, openingOn: "2026-12-01" }] });
	assert.equal((await made.json()).status, "saved");
	const bys = fin.raw.prepare("SELECT DISTINCT by FROM changes").all().map((r) => r.by);
	assert.deepEqual(bys, [mail("tr")], "the books record the session's own address");
	assert.equal((await call("v", "entry/void", { book: "SP27", entryId: 1, reason: "x" })).status, 403);
	assert.equal((await call("tr", "entry/void", { book: "SP27", entryId: 1, reason: "x" })).status, 403);
	assert.notEqual((await call("h", "entry/void", { book: "SP27", entryId: 1, reason: "x" })).status, 403);
	for (const [path, extra] of [["dues/unpay", { memberId: 1 }], ["reimb/unpay", { reqId: 1 }]]) {
		assert.equal((await call("tr", path, { book: "SP27", reason: "x", ...extra })).status, 403, `${path}: the president's alone`);
	}
	// A request filed earlier under one of the treasurer's other (old) addresses is still
	// theirs: approving it is flagged as a self-approval.
	await db.run(addEmail({ memberId: idOf("tr"), email: "tr-old@example.test", by: idOf("h"), at: AT, writeId: wid() }));
	await db.run(removeEmail({ memberId: idOf("tr"), email: "tr-old@example.test", season: S, by: idOf("h"), at: AT, writeId: wid() }));
	fin.raw.exec(`INSERT INTO receipts (receipt_key, content_type, bytes, uploaded_by, created_at) VALUES ('r/00000000-0000-4000-8000-000000000001', 'image/jpeg', 10, 'tr-old@example.test', '2026-12-02')`);
	fin.raw.exec(`INSERT INTO reimbursements (book_id, client_id, requester_email, requester_name, purchase_date, merchant, purpose, category, cents, receipt_key, created_at)
		VALUES ('SP27', 'c-old', 'tr-old@example.test', 'Test tr', '2026-12-02', 'Shop', 'Balls', 'equipment', 1000, 'r/00000000-0000-4000-8000-000000000001', '2026-12-02')`);
	const reqId = fin.raw.prepare("SELECT req_id FROM reimbursements WHERE client_id = 'c-old'").get().req_id;
	assert.equal((await (await call("tr", "reimb/approve", { book: "SP27", reqId })).json()).status, "saved");
	assert.match(fin.raw.prepare("SELECT after_json FROM changes WHERE table_name = 'reimbursements' AND action = 'update' ORDER BY rowid DESC LIMIT 1").get().after_json, /"self_approved":true/);
	// An old address now someone else's live one no longer counts as the treasurer's.
	await db.run(createMember({ memberId: idOf("x"), displayName: "Test x", email: "tr-old@example.test", season: S, by: "setup", at: AT, writeId: wid() }));
	fin.raw.exec(`INSERT INTO reimbursements (book_id, client_id, requester_email, requester_name, purchase_date, merchant, purpose, category, cents, receipt_key, created_at)
		VALUES ('SP27', 'c-old2', 'tr-old@example.test', 'Test x', '2026-12-02', 'Shop', 'Cones', 'equipment', 500, 'r/00000000-0000-4000-8000-000000000001', '2026-12-02')`);
	const req2 = fin.raw.prepare("SELECT req_id FROM reimbursements WHERE client_id = 'c-old2'").get().req_id;
	assert.equal((await (await call("tr", "reimb/approve", { book: "SP27", reqId: req2 })).json()).status, "saved");
	assert.doesNotMatch(fin.raw.prepare("SELECT after_json FROM changes WHERE table_name = 'reimbursements' AND action = 'update' ORDER BY rowid DESC LIMIT 1").get().after_json, /self_approved/);
	// Role taken back: out on the next request, same session.
	await db.run(revokeRole({ memberId: idOf("v"), season: S, role: "V", by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await me("v")).status, 403);
	// No session, no Access: signed out. Sign-in switched off: the session is ignored.
	assert.equal((await worker.fetch(new Request(`${HOST}/api/finance/me`), e)).status, 401);
	assert.equal((await worker.fetch(new Request(`${HOST}/api/finance/me`, { headers: asCookie(raw.h) }), { ...e, GOOGLE_CLIENT_SECRET: undefined })).status, 401);
	// A failed session lookup is 503, never the Access fallback.
	const broken = { ...db, prepare: (sql) => (/FROM login_sessions s/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("down"); } }) } : db.prepare(sql)) };
	assert.equal((await worker.fetch(new Request(`${HOST}/api/finance/me`, { headers: asCookie(raw.h) }), { ...e, MEMBERS_DB: broken })).status, 503);
});

// ---- League records through a Google session: enter H/MD/MM, 확정 H/MD, fixes H/MD/V ----

function leagueStandIn() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	const dir = new URL("../migrations-league/", import.meta.url);
	for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(f, dir), "utf8"));
	// An accounts row for the match manager's address as owner: the session path must not read it.
	raw.exec(`INSERT INTO accounts VALUES ('${mail("mm")}', 'listed', 'owner', 'x', NULL)`);
	return wrap(raw);
}

test("league records with a Google session: rights from this semester's roles, the accounts list ignored", async () => {
	const db = await staffDb();
	for (const [k, roles] of [["md", ["MD"]], ["tr", ["TR"]], ["vp", ["V"]], ["vm", ["V", "MM"]]]) {
		await db.run(createMember({ memberId: idOf(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) await db.run(grantRole({ memberId: idOf(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	const e = env(db, { LEAGUE_DB: leagueStandIn(), ASSETS: { fetch() { throw new Error("no assets"); } } });
	const raw = {};
	for (const k of ["h", "md", "mm", "tr", "vp", "vm"]) raw[k] = (await signIn(e, { sub: `l-${k}`, email: mail(k) })).session;
	const me = async (k, extra = {}) => { const r = await worker.fetch(new Request(`${HOST}/api/league/me`, { headers: asCookie(raw[k]) }), { ...e, ...extra }); return { status: r.status, body: await r.json() }; };
	assert.deepEqual((await me("h")).body, { email: mail("h"), role: "owner", name: "Test h", canCorrect: true });
	assert.equal((await me("md")).body.role, "owner");
	assert.equal((await me("md")).body.canCorrect, true);
	assert.equal((await me("mm")).body.role, "manager", "the accounts list says owner; the members rows decide");
	assert.equal((await me("mm")).body.canCorrect, false, "a match manager enters, never fixes a confirmed week");
	assert.deepEqual((await me("vp")).body, { email: mail("vp"), role: "manager", name: "Test vp", canCorrect: true }, "enters with the match managers since 2026-12-20");
	assert.deepEqual([(await me("vm")).body.role, (await me("vm")).body.canCorrect], ["manager", true]);
	assert.equal((await me("tr")).status, 401, "no league rights for a treasurer");
	const approve = (k) => worker.fetch(new Request(`${HOST}/api/league/approve`, {
		method: "POST", body: JSON.stringify({ league: "ZZ99-L1", week: 1, seenVersion: 0 }),
		headers: { ...asCookie(raw[k]), Origin: HOST, "X-Kicks-League": "1", "Content-Type": "application/json" },
	}), e);
	assert.equal((await approve("mm")).status, 403, "확정 is not a match manager's");
	for (const k of ["vp", "vm"]) assert.equal((await approve(k)).status, 403, "확정 is not the vice president's");
	// Fixes and names: H, MD and V; never a match manager alone. Entry in an open week: H, MD, MM and V.
	const post = (k, route, body) => worker.fetch(new Request(`${HOST}/api/league/${route}`, {
		method: "POST", body: JSON.stringify(body),
		headers: { ...asCookie(raw[k]), Origin: HOST, "X-Kicks-League": "1", "Content-Type": "application/json" },
	}), e);
	const players = (k) => worker.fetch(new Request(`${HOST}/api/league/players`, { headers: asCookie(raw[k]) }), e);
	for (const k of ["h", "md", "vp", "vm"]) {
		assert.equal((await players(k)).status, 200, `${k} reads the players list`);
		assert.notEqual((await post(k, "correct", {})).status, 403, `${k} may fix a confirmed week`);
		assert.notEqual((await post(k, "player-name", {})).status, 403, `${k} may rename`);
	}
	assert.equal((await players("mm")).status, 403);
	for (const route of ["correct", "player-name"]) assert.equal((await post("mm", route, {})).status, 403, `${route} is not a match manager's`);
	for (const route of ["goal", "goal/void", "goal/replace", "attendance", "match-status"]) {
		assert.notEqual((await post("vp", route, {})).status, 403, `${route}: the vice president enters`);
		assert.notEqual((await post("vm", route, {})).status, 403, `${route}: a vice president who is also a match manager enters`);
		assert.equal((await post("tr", route, {})).status, 401, `${route}: nothing for a treasurer`);
	}
	// Requests that write nothing (no such week; a malformed body) store no accounts row.
	for (const k of ["h", "md"]) assert.equal((await approve(k)).status, 404);
	await worker.fetch(new Request(`${HOST}/api/league/goal`, { method: "POST", body: "{}", headers: { ...asCookie(raw.h), Origin: HOST, "X-Kicks-League": "1", "Content-Type": "application/json" } }), e);
	assert.equal(e.LEAGUE_DB.raw.prepare("SELECT COUNT(*) AS n FROM accounts WHERE account_id IN (?, ?)").get(mail("h"), mail("md")).n, 0, "a refused or empty request stores no accounts row");
	// A real write by someone not on the old accounts list goes through (change_log needs an
	// accounts row: theirs is made disabled, so it opens nothing through Access).
	const L = e.LEAGUE_DB.raw;
	L.exec(`INSERT INTO seasons VALUES ('ZZ99', 'Test', 0); INSERT INTO leagues VALUES ('ZZ99-L1', 'ZZ99', 1, 0);
		INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('ZZ99-L1', 'T1', 'Red', 0), ('ZZ99-L1', 'T2', 'Blue', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES ('ZZ99-L1-W01-M01', 'ZZ99-L1', 1, 'T1', 'T2', 0);
		INSERT INTO league_weeks (league_id, week) VALUES ('ZZ99-L1', 1);`);
	const status = await worker.fetch(new Request(`${HOST}/api/league/match-status`, {
		method: "POST", body: JSON.stringify({ matchId: "ZZ99-L1-W01-M01", status: "played", from: "scheduled" }),
		headers: { ...asCookie(raw.md), Origin: HOST, "X-Kicks-League": "1", "Content-Type": "application/json" },
	}), e);
	assert.equal(status.status, 200, JSON.stringify(await status.clone().json()));
	assert.equal(L.prepare("SELECT COUNT(*) AS n FROM change_log WHERE account_id = ?").get(mail("md")).n, 1);
	assert.notEqual(L.prepare("SELECT disabled_at FROM accounts WHERE account_id = ?").get(mail("md")).disabled_at, null);
	assert.equal(L.prepare("SELECT role FROM accounts WHERE account_id = ?").get(mail("mm")).role, "owner", "an existing row is left as it was");
	for (const k of ["h", "md"]) assert.notEqual((await approve(k)).status, 403, `${k} may 확정`);
	// Real writes by the vice president, logged under their own address.
	L.exec(`INSERT INTO players (player_id, name, status, sort_order) VALUES ('P1', '가나다', 'active', 0), ('P2', '라마바', 'active', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, status, home_score, away_score, sort_order)
			VALUES ('ZZ99-L1-W02-M01', 'ZZ99-L1', 2, 'T1', 'T2', 'played', 1, 0, 1);
		INSERT INTO league_weeks (league_id, week, approved_at) VALUES ('ZZ99-L1', 2, 'x');
		INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('ZZ99-L1', 2, 'P1', 'T1', 1, 0), ('ZZ99-L1', 2, 'P2', 'T2', 1, 1);
		INSERT INTO goal_events (client_id, match_id, for_team_id, minute, scorer_player_id, sort_order) VALUES ('goal-vp-0001', 'ZZ99-L1-W02-M01', 'T1', 3, 'P1', 0);`);
	const version = (w) => L.prepare("SELECT draft_version AS v FROM league_weeks WHERE week = ?").get(w).v;
	const fixed = await post("vp", "correct", { league: "ZZ99-L1", week: 2, seenVersion: version(2), requestId: "req-vp-0001", reason: "불참이었음", attendance: [{ playerId: "P2", teamId: "T2", games: 0 }] });
	assert.equal(fixed.status, 200, JSON.stringify(await fixed.clone().json()));
	assert.equal((await fixed.json()).status, "saved");
	assert.equal(L.prepare("SELECT games FROM attendance WHERE week = 2 AND player_id = 'P2'").get().games, 0);
	assert.equal(L.prepare("SELECT COUNT(*) AS n FROM change_log WHERE account_id = ? AND table_name = 'attendance'").get(mail("vp")).n, 1, "the fix is in the log under their address");
	const renamed = await post("vp", "player-name", { playerId: "P2", from: "라마바", name: "라마바나" });
	assert.deepEqual([renamed.status, (await renamed.json()).status], [200, "saved"]);
	assert.equal(L.prepare("SELECT name FROM players WHERE player_id = 'P2'").get().name, "라마바나");
	assert.equal(L.prepare("SELECT COUNT(*) AS n FROM change_log WHERE account_id = ? AND table_name = 'players' AND row_key = 'P2'").get(mail("vp")).n, 1, "so is the rename");
	const notYet = await post("vp", "correct", { league: "ZZ99-L1", week: 1, seenVersion: version(1), requestId: "req-vp-0002", reason: "x", matches: [{ matchId: "ZZ99-L1-W01-M01", status: "cancelled" }] });
	assert.deepEqual([notYet.status, (await notYet.json()).status], [409, "not_confirmed"], "an open week is not fixed this way");
	assert.equal(L.prepare("SELECT status FROM matches WHERE match_id = 'ZZ99-L1-W01-M01'").get().status, "played");
	const entered = await post("vm", "match-status", { matchId: "ZZ99-L1-W01-M01", status: "cancelled", from: "played" });
	assert.equal(entered.status, 200, "a vice president who is also a match manager enters an open week");
	assert.equal(L.prepare("SELECT status FROM matches WHERE match_id = 'ZZ99-L1-W01-M01'").get().status, "cancelled");
	// Role taken back; sign-in off; a failed session lookup.
	await db.run(revokeRole({ memberId: idOf("md"), season: S, role: "MD", by: idOf("h"), at: AT, writeId: wid() }));
	assert.equal((await me("md")).status, 401);
	assert.equal((await me("h", { GOOGLE_CLIENT_SECRET: undefined })).status, 401);
	const broken = { ...db, prepare: (sql) => (/FROM login_sessions s/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("down"); } }) } : db.prepare(sql)) };
	assert.equal((await me("h", { MEMBERS_DB: broken })).status, 503);
});

test("signing in again in the same browser ends the session that browser had", async () => {
	const db = await staffDb();
	const e = env(db);
	const first = await signIn(e, { sub: "9001", email: mail("h") });
	const other = await signIn(e, { sub: "9002", email: mail("mm") });
	// The second sign-in, sent with the first one's cookie (a switch of account in one browser).
	const start = await handleAuth(new Request(`${HOST}/auth/login`), e);
	const loc = new URL(start.headers.get("Location"));
	const attempt = valueOf(cookieNamed(start, LOGIN_COOKIE));
	const g = google(() => ({ sub: "9002", email: mail("mm"), nonce: loc.searchParams.get("nonce") }));
	const res = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${loc.searchParams.get("state")}`,
		{ headers: { Cookie: `${LOGIN_COOKIE}=${attempt}; ${SESSION_COOKIE}=${first.session}` } }), e, g);
	assert.equal(res.status, 303);
	const fresh = valueOf(cookieNamed(res, SESSION_COOKIE));
	assert.equal((await me(e, first.session)).signedIn, false, "the replaced cookie no longer counts");
	assert.equal((await me(e, fresh)).memberId, idOf("mm"));
	assert.equal((await me(e, other.session)).memberId, idOf("mm"), "sessions in other browsers stay");
	// A refused sign-in leaves the browser's session as it was.
	const start2 = await handleAuth(new Request(`${HOST}/auth/login`), e);
	const loc2 = new URL(start2.headers.get("Location"));
	const g2 = google(() => ({ sub: "9003", email: "stranger@example.test", nonce: loc2.searchParams.get("nonce") }));
	const refused = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${loc2.searchParams.get("state")}`,
		{ headers: { Cookie: `${LOGIN_COOKIE}=${valueOf(cookieNamed(start2, LOGIN_COOKIE))}; ${SESSION_COOKIE}=${fresh}` } }), e, g2);
	assert.equal(refused.status, 403);
	assert.equal((await me(e, fresh)).memberId, idOf("mm"));
});

test("a refusal after Google's answer leaves one log line with only its code", async () => {
	const db = await staffDb();
	const e = env(db);
	const lines = [];
	const warn = console.warn;
	console.warn = (...a) => lines.push(a.join(" "));
	try {
		await signIn(e, { sub: "9101", email: "stranger@example.test" });
		await signIn(e, { sub: "9102", email: mail("h"), email_verified: false });
	} finally { console.warn = warn; }
	assert.deepEqual(lines, ["kicks-login refused stage=roster status=0 code=not_staff", "kicks-login refused stage=claims status=0 code=unverified_email"]);
	assert.doesNotMatch(lines.join("\n"), /example\.test|9101|9102/, "no address, no account id");
});

test("a session lasts 30 days from the last visit: each visit moves it on, at most one write a day", async () => {
	assert.equal(SESSION_DAYS, 30);
	const db = await staffDb(), e = env(db), DAY = 86400_000, t0 = Date.now();
	const raw = (await signIn(e, { sub: "7001", email: mail("h") })).session;
	const hash = await sha256hex(raw);
	const ends = () => db.raw.prepare("SELECT expires_at FROM login_sessions WHERE session_hash = ?").get(hash).expires_at;
	const visit = async (at) => {
		const res = await handleAuth(new Request(`${HOST}/api/auth/me`, { headers: asCookie(raw) }), e, { now: at });
		assert.deepEqual(res.headers.getSetCookie(), [], "the cookie is never sent again");
		return (await res.json()).signedIn;
	};
	const first = ends();
	assert.equal(await visit(t0 + DAY / 2), true);
	assert.equal(ends(), first, "the same day: no write");
	let at = t0;
	for (let i = 0; i < 5; i++) {
		at += 29 * DAY;
		assert.equal(await visit(at), true);
		assert.ok(Math.abs(Date.parse(ends()) - (at + 30 * DAY)) < 2000);
	}
	// Two visits at once, a second apart: only the first moves the date.
	at += 2 * DAY;
	const both = db.prepare;
	let other1 = null;
	db.prepare = (sql) => {
		if (sql.startsWith("UPDATE login_sessions") && !other1) { db.prepare = both; other1 = new Date(at + 30 * DAY).toISOString().slice(0, 19) + "Z"; db.raw.prepare("UPDATE login_sessions SET expires_at = ? WHERE session_hash = ?").run(other1, hash); }
		return both(sql);
	};
	assert.equal(await visit(at + 1000), true);
	assert.equal(ends(), other1);
	db.prepare = both;
	// A write that fails doesn't sign anyone out; the old date stands.
	const prepare = db.prepare, was = ends();
	db.prepare = (sql) => { if (sql.startsWith("UPDATE login_sessions")) throw new Error("down"); return prepare(sql); };
	assert.equal(await visit(at + 5 * DAY), true);
	assert.equal(ends(), was);
	db.prepare = prepare;
	// 30 days without a visit: over, and a later visit doesn't bring it back.
	assert.equal(await visit(at + 30 * DAY + 5000), false);
	assert.equal(ends(), was);
	// A session that was ended is never moved on.
	const other = (await signIn(e, { sub: "7001", email: mail("h") })).session;
	db.raw.prepare("UPDATE login_sessions SET ended_at = ? WHERE session_hash = ?").run(AT, await sha256hex(other));
	assert.equal(await readSession(db, other, t0 + 5 * DAY), null);
});

test("however often someone visits, 180 days after signing in they sign in again", async () => {
	assert.equal(SESSION_MAX_DAYS, 180);
	const db = await staffDb(), e = env(db), DAY = 86400_000, t0 = Date.now();
	const raw = (await signIn(e, { sub: "7001", email: mail("h") })).session, hash = await sha256hex(raw);
	const row = () => db.raw.prepare("SELECT created_at, expires_at FROM login_sessions WHERE session_hash = ?").get(hash);
	const start = Date.parse(row().created_at), end = start + 180 * DAY;
	for (let d = 10; d < 180; d += 10) assert.ok(await readSession(db, raw, t0 + d * DAY), `day ${d}`);
	assert.equal(Date.parse(row().expires_at), end, "moved on only as far as day 180");
	const prepare = db.prepare;
	let writes = 0;
	db.prepare = (sql) => { if (sql.startsWith("UPDATE login_sessions")) writes++; return prepare(sql); };
	assert.ok(await readSession(db, raw, end - 1000));
	assert.equal(writes, 0, "at the limit: nothing left to write");
	assert.equal(await readSession(db, raw, end), null);
	// The limit holds by itself, whatever end date a row has.
	db.raw.prepare("UPDATE login_sessions SET expires_at = ? WHERE session_hash = ?").run(new Date(end + 90 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z"), hash);
	assert.equal(await readSession(db, raw, end), null);
	// Signing in again starts over.
	assert.ok(await readSession(db, (await signIn(e, { sub: "7001", email: mail("h") })).session));
});
