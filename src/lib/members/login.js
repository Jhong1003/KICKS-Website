// Signing staff in with Google (own sign-in, step 1). OpenID Connect "authorization
// code" flow with PKCE, done by the Worker itself:
//
//   /auth/login     → a short-lived cookie with state, nonce and the PKCE verifier,
//                     then off to Google's sign-in page.
//   /auth/callback  → the state must match the cookie; the code is exchanged at Google's
//                     token endpoint (with the client secret and the verifier); the ID
//                     token is verified with jose (Google's keys, issuer, audience, expiry)
//                     and must carry our nonce and a verified e-mail address. Then the
//                     Google account is linked to a staff address (first time) and a
//                     session row is written; the browser gets only a random value whose
//                     SHA-256 is that row's key.
//
// Who someone is comes from the session; what they may do is still decided per request
// from their rows (authz.js), so a role taken back stops working at once. Linking: the
// first sign-in links the Google account (`sub`) to the live member_emails row with the
// verified address; later sign-ins find it by `sub`. The link counts only while that
// address row is live and the member is not purged (checked in SQL on every request).
//
// Nothing here stores an e-mail address, a name or a Google token. Audit rows (ids and
// codes only) are written when an account is linked, not on every sign-in.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { normalizeEmail, loadActorById, decide } from "./authz.js";

export const SESSION_COOKIE = "__Host-kicks-session";
export const LOGIN_COOKIE = "__Host-kicks-login";
/** A session ends this long after the last visit: every visit starts the days again (readSession). */
export const SESSION_DAYS = 30;
/** However often someone visits, they sign in again this long after the sign-in itself. */
export const SESSION_MAX_DAYS = 180;
/** How long the browser keeps the cookie. Only the server's date above decides whether it counts. */
export const COOKIE_DAYS = 400;
export const LOGIN_MINUTES = 10;
/** Ended and expired sessions are removed this long after they stopped counting. */
export const KEEP_OLD_SESSIONS_DAYS = 30;
export const DEFAULT_NEXT = "/staff/";
/** The members' own page (src/pages/my.astro): signing in from there may ask to join (join.js). */
export const MEMBER_NEXT = "/my/";
/** Added to the state sent to Google by a sign-in from there, so it is known even when its cookie is gone. */
export const MEMBER_STATE = ".my";

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const SEASON_RE = /^(SP|FA)\d\d$/;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
/** 32 random bytes as base64url (43 characters). */
export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const sha256hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** Stands for one member in their own browser, never their id: every My KICKS answer carries it, so the page never
 *  puts two people's answers together after someone else signs in there. */
export const screenKey = async (memberId) => (await sha256hex(`kicks-my:${memberId}`)).slice(0, 16);
const sha256b64url = async (s) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
/** Time as stored: ISO, whole seconds, so text order is time order. */
export const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Same length and same characters, without stopping at the first difference. */
export function sameText(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** Sign-in is on only with the client id, the client secret and the members database. */
export function loginEnabled(env) {
	return typeof env?.GOOGLE_CLIENT_ID === "string" && /^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$/.test(env.GOOGLE_CLIENT_ID)
		&& typeof env.GOOGLE_CLIENT_SECRET === "string" && env.GOOGLE_CLIENT_SECRET.length >= 8
		&& Boolean(env.MEMBERS_DB);
}

/** The one switch for members signing in and asking to join: only the exact value "on" opens it. */
export const memberJoinOpen = (env) => env?.MEMBER_JOIN === "on";

/**
 * Who the members' page /my/ answers: every member while the switch is "on"; while it is
 * "preview", only this semester's president and vice president (PREVIEW_ROLES), signed in
 * by the staff rules, to look at it before it opens. Nobody can ask to join then
 * (memberJoinOpen is false). Any other value: nobody.
 */
export const myOpenTo = (env) => (env?.MEMBER_JOIN === "on" ? "all" : env?.MEMBER_JOIN === "preview" ? "preview" : null);
export const PREVIEW_ROLES = Object.freeze(["H", "V"]);

/** In preview: the session's member if they are an active president or vice president this semester, else null. Any failure = null. */
export async function previewMember(request, env, now = Date.now()) {
	try {
		const season = env.KICKS_CURRENT_SEASON;
		if (!SEASON_RE.test(season ?? "")) return null;
		const who = await signedInMember(request, env, now);
		if (!who) return null;
		const actor = await loadActorById(rows(env.MEMBERS_DB), who.memberId, season);
		return actor?.active && PREVIEW_ROLES.some((r) => actor.roles.has(r)) ? who : null;
	} catch {
		return null;
	}
}

/**
 * Where to go after signing in: a staff page on this site only (/staff or /admin and
 * below), never another site, a protocol-relative path or a dot segment. The members'
 * page counts only while that is open to someone (`member`; myOpenTo).
 */
export function safeNext(next, member = false) {
	if (member === true && next === MEMBER_NEXT) return MEMBER_NEXT;
	if (typeof next !== "string" || next.length > 200) return DEFAULT_NEXT;
	if (!/^\/(staff|admin)(\/[A-Za-z0-9_~\-/.]*)?$/.test(next) || next.includes("//") || /(^|\/)\.\.?(\/|$)/.test(next)) return DEFAULT_NEXT;
	return next;
}

export function cookieValue(request, name) {
	for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
		const i = part.indexOf("=");
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
	}
	return null;
}

export const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
export const clearCookie = (name) => cookie(name, "", 0);

/**
 * The redirect to Google and the cookie that remembers this attempt. `invite`: the one-time join
 * link it was begun with (invite.js), kept with this attempt alone, so it never meets another sign-in.
 */
export async function startLogin({ origin, next, clientId, member = false, invite = null }) {
	const to = safeNext(next, member);
	const state = randomToken(), nonce = randomToken(), verifier = randomToken();
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: `${origin}/auth/callback`,
		response_type: "code",
		scope: "openid email",
		state: to === MEMBER_NEXT ? state + MEMBER_STATE : state, nonce,
		code_challenge: await sha256b64url(verifier),
		code_challenge_method: "S256",
		prompt: "select_account",
	});
	const value = b64url(enc.encode(JSON.stringify({ s: state, n: nonce, v: verifier, r: to, ...(invite && { i: invite }) })));
	return { location: `${GOOGLE_AUTH}?${params}`, setCookie: cookie(LOGIN_COOKIE, value, LOGIN_MINUTES * 60) };
}

/** The attempt remembered in the cookie, or null when it is missing or malformed. */
export function readAttempt(raw, member = false) {
	if (typeof raw !== "string" || raw.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
	try {
		const a = JSON.parse(new TextDecoder().decode(fromB64url(raw)));
		if (![a?.s, a?.n, a?.v].every((t) => typeof t === "string" && TOKEN_RE.test(t))) return null;
		const to = safeNext(a.r, member);
		return { state: a.s, nonce: a.n, verifier: a.v, next: to, invite: to === MEMBER_NEXT && typeof a.i === "string" && /^[0-9a-f]{48}$/.test(a.i) ? a.i : null };
	} catch {
		return null;
	}
}

let jwks = null;
/**
 * Google's ID token, checked with jose: signature (Google's published keys, or `keys` in
 * tests), issuer, audience, RS256 only, expiry (exp, iat and sub must be there), and
 * issued in the last 10 minutes.
 */
export async function verifyGoogleIdToken(idToken, clientId, keys) {
	const keySet = keys ?? (jwks ??= createRemoteJWKSet(new URL(GOOGLE_CERTS)));
	const { payload } = await jwtVerify(idToken, keySet, { issuer: GOOGLE_ISSUERS, audience: clientId, algorithms: ["RS256"], maxTokenAge: "10m", requiredClaims: ["exp", "iat", "sub"] });
	return payload;
}

/**
 * One log line when Google's answer is refused, so a failed sign-in can be told apart in the
 * Worker logs: the stage, the HTTP status and a short code. Only [A-Za-z0-9_ ] is kept and at
 * most 60 characters, so nothing from the token, the code or a person can end up there.
 */
export function logRefusal(stage, status, code) {
	const safe = String(code ?? "").replace(/[^A-Za-z0-9_ ]/g, "").slice(0, 60);
	console.warn(`kicks-login refused stage=${stage} status=${Number(status) || 0} code=${safe || "none"}`);
}

/** The authorization code exchanged at Google's token endpoint: the ID token, or null. */
async function exchangeCode({ code, verifier, origin, env, fetchImpl }) {
	const res = await fetchImpl(GOOGLE_TOKEN, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams({
			code, code_verifier: verifier, grant_type: "authorization_code",
			client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
			redirect_uri: `${origin}/auth/callback`,
		}),
		signal: AbortSignal.timeout(10_000),
	});
	const body = await res.json().catch(() => null);
	if (!res.ok) {
		// Google's own OAuth error code only (e.g. invalid_client, redirect_uri_mismatch): never the
		// description, the code or anything sent.
		logRefusal("token", res.status, body?.error);
		return null;
	}
	if (typeof body?.id_token !== "string") logRefusal("token", res.status, "no_id_token");
	return typeof body?.id_token === "string" ? body.id_token : null;
}

/**
 * Who Google says signed in, after every check: { sub, email } or { error }.
 * deps: { fetch, verifyIdToken } (stand-ins in tests).
 */
export async function googleIdentity({ code, attempt, origin, env, deps = {} }) {
	if (typeof code !== "string" || !code || code.length > 2048) return { error: "bad_request" };
	let payload;
	try {
		const idToken = await exchangeCode({ code, verifier: attempt.verifier, origin, env, fetchImpl: deps.fetch ?? fetch });
		if (!idToken) return { error: "google_refused" };
		payload = await (deps.verifyIdToken ?? verifyGoogleIdToken)(idToken, env.GOOGLE_CLIENT_ID);
	} catch (e) {
		// jose's error code and, for a claim, its name (e.g. ERR_JWT_CLAIM_VALIDATION_FAILED iat).
		logRefusal("verify", 0, `${e?.code ?? e?.name ?? "error"}${e?.claim ? ` ${e.claim}` : ""}`);
		return { error: "google_refused" };
	}
	if (!payload || !sameText(payload.nonce, attempt.nonce)) { logRefusal("nonce", 0, "mismatch"); return { error: "google_refused" }; }
	if (payload.azp != null && payload.azp !== env.GOOGLE_CLIENT_ID) { logRefusal("azp", 0, "mismatch"); return { error: "google_refused" }; }
	if (typeof payload.sub !== "string" || !/^[0-9A-Za-z_-]{1,255}$/.test(payload.sub)) { logRefusal("sub", 0, "shape"); return { error: "google_refused" }; }
	if (payload.email_verified !== true) { logRefusal("claims", 0, "unverified_email"); return { error: "unverified_email" }; }
	const email = normalizeEmail(payload.email);
	if (!email) { logRefusal("claims", 0, "no_email"); return { error: "unverified_email" }; }
	return { sub: payload.sub, email, authoritative: googleOwnsAddress(email, payload.hd) };
}

/**
 * Is Google the one that says who owns this address today? Yes for Gmail, and for a
 * Google Workspace account whose `hd` (its organisation's domain) is the address's own
 * domain. For any other address Google only checked it once, when the account was made,
 * so someone who has since lost that mailbox could still have such an account: those
 * can't be linked (Google's own advice for using `email` to find an account).
 */
export function googleOwnsAddress(email, hd) {
	const domain = email.slice(email.lastIndexOf("@") + 1);
	if (domain === "gmail.com" || domain === "googlemail.com") return true;
	return typeof hd === "string" && hd.toLowerCase() === domain;
}

// A Google link counts while its address row is live and its member isn't purged.
const LIVE_LINK = `JOIN member_emails e ON e.email_id = i.email_id AND e.removed_at IS NULL AND e.member_id = i.member_id
	JOIN members m ON m.member_id = i.member_id AND m.purged_at IS NULL`;

/**
 * Link (first time) and open a session, in one batch whose statements re-check
 * everything they rely on. Returns { ok: true, memberId } or { error }:
 *   not_staff        — no live staff address for this Google account
 *   linked_elsewhere — that address is already linked to another Google account
 */
export async function openSession(db, { sub, email, authoritative, season, sessionHash, now, writeId, replaces = null }) {
	if (!SEASON_RE.test(season ?? "")) return { error: "unavailable" };
	const at = iso(now), expires = iso(now + SESSION_DAYS * 86400_000), cutoff = iso(now - KEEP_OLD_SESSIONS_DAYS * 86400_000);
	const one = async (sql, ...p) => (await db.prepare(sql).bind(...p).first()) ?? null;
	const linked = await one(`SELECT i.member_id FROM login_identities i ${LIVE_LINK} WHERE i.sub = ?1`, sub);
	const statements = [
		[`DELETE FROM login_sessions WHERE (ended_at IS NOT NULL AND ended_at < ?1) OR expires_at < ?1`, [cutoff]],
	];
	if (!linked) {
		// Checked before the roster is read, so this answer says nothing about who is on it.
		if (authoritative !== true) return { error: "not_google_mail" };
		const row = await one(`SELECT e.email_id, e.member_id FROM member_emails e JOIN members m ON m.member_id = e.member_id AND m.purged_at IS NULL
			WHERE e.email = ?1 AND e.removed_at IS NULL`, email);
		if (!row) return { error: "not_staff" };
		const holder = await one("SELECT sub FROM login_identities WHERE email_id = ?1", row.email_id);
		if (holder && holder.sub !== sub) return { error: "linked_elsewhere" };
		const mine = await one("SELECT member_id, email_id FROM login_identities WHERE sub = ?1", sub);
		if (mine && mine.member_id !== row.member_id) return { error: "not_staff" };
		const liveRow = `EXISTS (SELECT 1 FROM member_emails e JOIN members m ON m.member_id = e.member_id AND m.purged_at IS NULL
			WHERE e.email_id = ?2 AND e.member_id = ?3 AND e.removed_at IS NULL)
			AND EXISTS (SELECT 1 FROM member_terms t WHERE t.member_id = ?3 AND t.season = ?6 AND t.status = 'active')`;
		statements.push(["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [writeId, at]]);
		statements.push(mine
			// Same person, a new address row (the old one was removed): move the link.
			? [`UPDATE login_identities SET email_id = ?2, linked_at = ?4, write_id = ?5
				WHERE sub = ?1 AND member_id = ?3 AND email_id = ?7 AND ${liveRow}
				  AND NOT EXISTS (SELECT 1 FROM login_identities o WHERE o.email_id = ?2 AND o.sub <> ?1)`,
				[sub, row.email_id, row.member_id, at, writeId, season, mine.email_id]]
			: [`INSERT INTO login_identities (sub, email_id, member_id, linked_at, write_id)
				SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${liveRow}
				  AND NOT EXISTS (SELECT 1 FROM login_identities o WHERE o.email_id = ?2 OR o.sub = ?1)`,
				[sub, row.email_id, row.member_id, at, writeId, season]]);
		// A moved link starts clean: every session of this Google account from before ends.
		if (mine) statements.push([`UPDATE login_sessions SET ended_at = ?2 WHERE sub = ?1 AND ended_at IS NULL
			AND EXISTS (SELECT 1 FROM login_identities WHERE sub = ?1 AND write_id = ?3)`, [sub, at, writeId]]);
		statements.push([`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, ?3, 'member', ?2, ?4 WHERE EXISTS (SELECT 1 FROM login_identities WHERE write_id = ?4)`,
			[at, row.member_id, mine ? "login.relink" : "login.link", writeId]]);
	}
	statements.push([`INSERT INTO login_sessions (session_hash, sub, created_at, expires_at)
		SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM login_identities i ${LIVE_LINK}
			JOIN member_terms t ON t.member_id = i.member_id AND t.season = ?5 AND t.status = 'active'
			WHERE i.sub = ?2)`,
		[sessionHash, sub, at, expires, season]]);
	// Signing in again in the same browser (perhaps as someone else) ends the session that
	// browser had, once the new one is in: a kept copy of the old cookie is then worth nothing.
	if (typeof replaces === "string" && /^[0-9a-f]{64}$/.test(replaces) && replaces !== sessionHash) {
		statements.push([`UPDATE login_sessions SET ended_at = ?2 WHERE session_hash = ?1 AND ended_at IS NULL
			AND EXISTS (SELECT 1 FROM login_sessions WHERE session_hash = ?3)`, [replaces, at, sessionHash]]);
	}
	try {
		await db.batch(statements.map(([sql, p]) => db.prepare(sql).bind(...p)));
	} catch {
		return { error: "not_staff" };
	}
	const opened = await one(`SELECT i.member_id FROM login_sessions s JOIN login_identities i ON i.sub = s.sub ${LIVE_LINK}
		WHERE s.session_hash = ?1`, sessionHash);
	return opened ? { ok: true, memberId: opened.member_id } : { error: "not_staff" };
}

/**
 * The signed-in staff member for this cookie value: { memberId, email, sessionHash }, or
 * null when there is no such live session. A database error is thrown, never read as
 * "no session": a caller must not fall back to another sign-in on a failed lookup.
 *
 * A visit starts the SESSION_DAYS again, written at most once a day per session and never past
 * SESSION_MAX_DAYS from the sign-in, which is checked on its own as well. Only the row
 * changes, never the cookie, so a late answer can't put an old cookie over a newer sign-in.
 */
export async function readSession(db, raw, now = Date.now()) {
	if (typeof raw !== "string" || !TOKEN_RE.test(raw) || !db) return null;
	const sessionHash = await sha256hex(raw);
	const row = await db.prepare(`SELECT i.member_id, e.email, s.created_at, s.expires_at FROM login_sessions s JOIN login_identities i ON i.sub = s.sub ${LIVE_LINK}
		WHERE s.session_hash = ?1 AND s.ended_at IS NULL AND s.expires_at > ?2 AND s.created_at > ?3`)
		.bind(sessionHash, iso(now), iso(now - SESSION_MAX_DAYS * 86400_000)).first();
	if (!row) return null;
	const until = iso(Math.min(now + SESSION_DAYS * 86400_000, Date.parse(row.created_at) + SESSION_MAX_DAYS * 86400_000));
	const dayOld = iso(now + (SESSION_DAYS - 1) * 86400_000);
	if (row.expires_at < until && row.expires_at < dayOld) {
		try {
			await db.prepare("UPDATE login_sessions SET expires_at = ?2 WHERE session_hash = ?1 AND ended_at IS NULL AND expires_at > ?3 AND expires_at < ?2 AND expires_at < ?4")
				.bind(sessionHash, until, iso(now), dayOld).run();
		} catch { /* still signed in until the date it had; the next visit tries again */ }
	}
	return { memberId: row.member_id, email: row.email, sessionHash };
}

/**
 * The member signed in on this request through a Google session, or null:
 * { memberId, email (the staff address the session came through), sessionHash }.
 * Only while sign-in is switched on (loginEnabled): removing the client secret or id stops
 * every session from counting, but the rows stay, so putting the secret back makes the
 * unexpired ones count again. To end them for good, end the rows too (docs/members-runbook.md,
 * "Ending every Google session").
 */
export async function signedInMember(request, env, now = Date.now()) {
	if (!loginEnabled(env)) return null;
	return readSession(env.MEMBERS_DB, cookieValue(request, SESSION_COOKIE), now);
}

/**
 * Who is signed in for a staff API: { email, memberId } from the Google session when there
 * is one (the address is the live member_emails row it came through, so every rule that
 * goes by "the address they signed in with" holds as before), otherwise { email,
 * memberId: null } from `fallback` (the Cloudflare Access check, while Access is still in
 * place), or null. A failed session lookup throws: it never falls back to Access, which
 * could be someone else's token in the same browser. The caller must check that the
 * actor it loads by `email` is `memberId` (sameMember).
 */
export async function staffSignIn(request, env, fallback) {
	const session = await signedInMember(request, env);
	if (session) return { email: session.email, memberId: session.memberId };
	const email = await fallback(request, env);
	return email ? { email, memberId: null } : null;
}

/** The actor loaded by address is still the member the session belongs to. */
export const sameMember = (who, actor) => who.memberId == null || actor?.memberId === who.memberId;

/**
 * The one permission check for the new sign-in: may the signed-in member do `action`
 * (authz.js ACTIONS) this semester? Roles come from the server's current semester,
 * never the request. { allow, status, memberId }.
 */
export async function memberCan(request, env, action, target = {}) {
	const season = env?.KICKS_CURRENT_SEASON;
	if (!SEASON_RE.test(season ?? "")) return { allow: false, status: "unavailable", memberId: null };
	let who;
	try {
		who = await signedInMember(request, env);
	} catch {
		return { allow: false, status: "lookup_failed", memberId: null };
	}
	if (!who) return { allow: false, status: "sign_in", memberId: null };
	let actor;
	try {
		actor = await loadActorById(rows(env.MEMBERS_DB), who.memberId, season);
	} catch {
		return { allow: false, status: "lookup_failed", memberId: who.memberId };
	}
	return { ...decide(actor, action, target), memberId: who.memberId };
}

/** authz.js reads rows through `db.all(sql, ...params)`. */
export const rows = (db) => ({ all: async (sql, ...p) => (await db.prepare(sql).bind(...p).all()).results ?? [] });

/**
 * Sign out: the session for this cookie value ends now, whatever state its link is in.
 * Throws when the database can't be reached, so the caller never reports a sign-out
 * that didn't happen.
 */
export async function endSession(db, raw, now = Date.now()) {
	if (typeof raw !== "string" || !TOKEN_RE.test(raw)) return;
	await db.prepare("UPDATE login_sessions SET ended_at = ?2 WHERE session_hash = ?1 AND ended_at IS NULL").bind(await sha256hex(raw), iso(now)).run();
}

export const sessionCookie = (raw) => cookie(SESSION_COOKIE, raw, COOKIE_DAYS * 86400);
