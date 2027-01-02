// Sign-in with Google: /auth/login, /auth/callback, /auth/logout and /api/auth/me for
// staff (rules in src/lib/members/login.js), and, for the members' page /my/, the same
// sign-in with ?next=/my/ plus /api/auth/join (rules in src/lib/members/join.js). Off (404 everywhere) unless GOOGLE_CLIENT_ID (a var), GOOGLE_CLIENT_SECRET
// (a Worker secret, never in the repo) and MEMBERS_DB are all there, and only on the
// hosts it is made for. /auth/login and /auth/callback are rate limited per address
// (LOGIN_LIMIT); POST /auth/logout needs the same origin and X-Kicks-Auth: 1.
//
//   GET  /auth/login?next=/staff/   → 302 to Google (sets a 10-minute attempt cookie)
//   GET  /auth/callback?code&state  → 303 to `next` with the session cookie, or a short error page
//   POST /auth/logout               → { ok: true } and the cookie cleared
//   GET  /api/auth/me               → { ok, signedIn, memberId?, name?, season?, roles? }
//
// Members (MEMBER_JOIN "on"; anything else = /api/auth/join is 404 and next=/my/ is not a
// place to go, so nothing below can be reached):
//   GET  /auth/login?next=/my/      → as above; /auth/callback then always goes to /my/. Someone
//                                     the club knows gets a session (staff on the list too, by
//                                     the staff rules first). Anyone else gets none: a cookie
//                                     says where they stand, or holds the ticket for the name form
//   GET  /api/auth/join             → { ok, state, season, email?, form? | name? }, state one of signed_out,
//                                     name, pending, season_pending, member
//   POST /api/auth/join { name, form } → { ok, state: "pending" } or a code ("changed": another
//                                     tab has signed in as someone else since the form was drawn)
//   POST /api/auth/invite { token } → with an accepted player's one-time link (/my/#join=<token>,
//                                     rules in src/lib/members/invite.js): { ok, to }, Google's
//                                     page, and the attempt cookie that carries the link; or
//                                     "invite_dead". Nothing is used up here: /auth/callback makes
//                                     them a member, without a name form or an approval. Someone
//                                     the club knows already just signs in
// Their sign-ins have a limit of their own (JOIN_LIMIT): a meeting on one Wi-Fi may share
// one address. What an unknown person is told never depends on who is registered.
// While MEMBER_JOIN is "preview", asking to join stays shut; GET /api/auth/join answers
// { state: "member" } to this semester's president and vice president, and 404, as when
// switched off, to anyone else. next=/my/ is then the staff sign-in, by the staff rules alone,
// that comes back to /my/: someone it refuses gets nothing, not even the reason.
import {
	loginEnabled, logRefusal, startLogin, readAttempt, googleIdentity, openSession, signedInMember, endSession,
	cookieValue, clearCookie, sessionCookie, cookie, randomToken, sha256hex, screenKey, rows, LOGIN_COOKIE, SESSION_COOKIE,
	memberJoinOpen, myOpenTo, previewMember, safeNext, MEMBER_NEXT, MEMBER_STATE,
} from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";
import { startJoin, submitJoin, ticketState, formId, dropTicket, autoLinkPlayers, leaguePlayers, REQUEST_DAYS } from "../../src/lib/members/join.js";
import { inviteOpen, redeemInvite } from "../../src/lib/members/invite.js";

/**
 * Where someone without a session stands: the name form's ticket (also once it is used, the
 * server knows its request), or one of these two words. Only a sign-in or a sign-out writes
 * it: a late answer to a name form must not touch what a newer sign-in left here.
 */
export const JOIN_COOKIE = "__Host-kicks-join";
const WAITING = ["pending", "season_pending"];
const BODY_MAX = 2000;

/** The hosts sign-in is made for (each one's /auth/callback is registered with Google). */
export const LOGIN_HOSTS = ["kicksuiuc.com", "www.kicksuiuc.com"];

const BASE = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"X-Robots-Tag": "noindex, nofollow",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
};
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...BASE, "Content-Type": "application/json", ...extra } });

const MESSAGES = {
	not_staff: "운영진 명단에 없는 구글 계정이에요. 운영진으로 등록된 이메일의 구글 계정으로 로그인해 주세요.",
	linked_elsewhere: "이 이메일은 이미 다른 구글 계정과 연결돼 있어요. 회장에게 문의해 주세요.",
	unverified_email: "구글에서 이메일 확인이 안 된 계정이에요.",
	not_google_mail: "처음 연결은 Gmail 주소(또는 그 학교·회사가 구글로 관리하는 주소)로만 할 수 있어요. 운영진 명단의 이메일을 Gmail 주소로 바꿔 달라고 회장에게 요청해 주세요.",
	expired: "로그인 시간이 지났어요. 다시 시도해 주세요.",
	cancelled: "로그인을 취소했어요.",
	google_refused: "구글 로그인을 확인하지 못했어요. 다시 시도해 주세요.",
	bad_request: "잘못된 요청이에요. 다시 시도해 주세요.",
	unavailable: "지금은 로그인할 수 없어요. 잠시 후 다시 시도해 주세요.",
	rate_limited: "시도가 너무 많아요. 잠시 후 다시 시도해 주세요.",
};

/** A short page for a sign-in that didn't work (no detail of why beyond the code's message). */
function errorPage(code, status = 400) {
	const text = MESSAGES[code] ?? MESSAGES.bad_request;
	const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>KICKS 운영진 로그인</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;color:#1b1b1b}a{color:#3f5128;font-weight:600}</style></head>
<body><h1 style="font-size:1.2rem">로그인하지 못했어요</h1><p>${text}</p><p><a href="/auth/login">다시 로그인</a> · <a href="/">홈으로</a></p></body></html>`;
	return new Response(html, { status, headers: { ...BASE, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "Set-Cookie": clearCookie(LOGIN_COOKIE) } });
}

/** Per-address limit on starting and finishing a sign-in. No binding = no sign-in at all. */
async function loginLimit(request, limiter) {
	try {
		if (typeof limiter?.limit !== "function") return "unavailable";
		const { success } = await limiter.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
		return success === true ? "ok" : "limited";
	} catch {
		return "unavailable";
	}
}

export function isAuthPath(pathname) {
	return pathname === "/auth/login" || pathname === "/auth/callback" || pathname === "/auth/logout" || pathname === "/api/auth/me" || pathname === "/api/auth/join"
		|| pathname === "/api/auth/invite";
}

/** Back to the members' page, which says what happened (`code`: one of its messages), still with the link they came with while it can be tried again. */
function toMemberPage(code = null, cookies = [clearCookie(LOGIN_COOKIE)], invite = null) {
	const headers = new Headers({ ...BASE, Location: `${MEMBER_NEXT}${code ? `?e=${code}` : ""}${invite ? `#join=${invite}` : ""}` });
	for (const c of cookies) headers.append("Set-Cookie", c);
	return new Response(null, { status: 303, headers });
}

/** Same origin, with our header: what a form on another site can't send. */
function ownRequest(request, url) {
	const site = request.headers.get("Sec-Fetch-Site");
	return request.headers.get("Origin") === url.origin && request.headers.get("X-Kicks-Auth") === "1" && (!site || site === "same-origin");
}

/**
 * Google has vouched for this person, who came from the members' page. A session when the
 * club knows the account; otherwise none, and the session this browser had ends. When
 * something fails here, this browser keeps nothing of whoever used it before either.
 * `join` false ("preview"): someone unknown can't ask to join, and goes back with nothing.
 * `invite`: the one-time link this sign-in began with. Someone unknown then becomes a member at
 * once, or is told the link doesn't work; they never get the name form without having asked for it.
 */
async function finishMember(request, env, who, now, { join, invite = null, players }) {
	const db = env.MEMBERS_DB, season = env.KICKS_CURRENT_SEASON;
	const old = cookieValue(request, SESSION_COOKIE);
	const done = [clearCookie(LOGIN_COOKIE)], nothing = [...done, clearCookie(SESSION_COOKIE), clearCookie(JOIN_COOKIE)];
	try {
		for (let tries = 0; tries < 2; tries++) {
			const raw = randomToken();
			const opened = await openSession(db, { ...who, season, sessionHash: await sha256hex(raw), now, writeId: `login-${randomToken().slice(0, 22)}`,
				replaces: old ? await sha256hex(old) : null });
			if (opened.ok) return toMemberPage(null, [...done, sessionCookie(raw), clearCookie(JOIN_COOKIE)]);
			if (opened.error === "unavailable") break;
			if (!join) {
				logRefusal("roster", 0, opened.error);
				await endSession(db, old, now);
				return toMemberPage(null, nothing);
			}
			if (invite) {
				const league = async () => { try { return players ?? await leaguePlayers(env.LEAGUE_DB); } catch { return null; } };
				const used = await redeemInvite(db, { token: invite, sub: who.sub, email: who.email, season, league, now });
				if (used === "joined") {
					// Their player, by the name alone. Never in the way: the hourly run tries again.
					const list = await league();
					try { if (list) await autoLinkPlayers(db, { players: list, now }); } catch { /* later */ }
					continue; // the session opens on the second look
				}
				if (used !== "known") {
					await endSession(db, old, now);
					return toMemberPage(`invite_${used}`, nothing);
				}
			}
			const { state, ticket } = await startJoin(db, { sub: who.sub, email: who.email, season, now });
			if (state === "member") continue; // approved just now: the session opens on the second look
			await endSession(db, old, now);
			return toMemberPage(null, [...done, clearCookie(SESSION_COOKIE),
				cookie(JOIN_COOKIE, state === "name" ? ticket : state, REQUEST_DAYS * 86400)]);
		}
	} catch { /* below */ }
	try {
		await endSession(db, old, now);
	} catch { /* the cookie goes all the same */ }
	return toMemberPage("unavailable", nothing, invite);
}

/** A small JSON object with exactly these keys, or null. */
async function smallBody(request, keys) {
	if (Number(request.headers.get("Content-Length") ?? 0) > BODY_MAX) return null;
	try {
		const text = await request.text(), body = text.length <= BODY_MAX ? JSON.parse(text) : null;
		return body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).sort().join() === keys ? body : null;
	} catch {
		return null;
	}
}

/** What every POST here checks first: our own page, and the members' own limit. Null = go on. */
async function refusePost(request, env, url) {
	if (!ownRequest(request, url)) return json({ ok: false, code: "forbidden" }, 403);
	const limit = await loginLimit(request, env.JOIN_LIMIT);
	return limit === "ok" ? null : json({ ok: false, code: limit === "limited" ? "rate_limited" : "unavailable" }, limit === "limited" ? 429 : 503);
}

/** POST { token }: off to Google with this one-time link, if it can still be used. */
async function handleInvite(request, env, url, now) {
	if (request.method !== "POST") return json({ ok: false, code: "method" }, 405);
	const no = await refusePost(request, env, url);
	if (no) return no;
	const body = await smallBody(request, "token");
	if (!body) return json({ ok: false, code: "bad_request" }, 400);
	if (!(await inviteOpen(env.MEMBERS_DB, { token: body.token, season: env.KICKS_CURRENT_SEASON, now }))) return json({ ok: false, code: "invite_dead" }, 410);
	const { location, setCookie } = await startLogin({ origin: url.origin, next: MEMBER_NEXT, clientId: env.GOOGLE_CLIENT_ID, member: true, invite: body.token });
	return json({ ok: true, to: location }, 200, { "Set-Cookie": setCookie });
}

/** GET: where this browser stands. POST { name }: the request itself. */
async function handleJoin(request, env, url, now) {
	const db = env.MEMBERS_DB, season = env.KICKS_CURRENT_SEASON;
	if (!/^(SP|FA)\d\d$/.test(season ?? "")) return json({ ok: false, code: "unavailable" }, 503);
	const held = cookieValue(request, JOIN_COOKIE);
	if (request.method === "GET") {
		const who = await signedInMember(request, env, now);
		if (who) {
			const actor = await loadActorById(rows(db), who.memberId, season);
			if (!actor?.active) return json({ ok: true, state: "season_pending", season });
			const member = await db.prepare("SELECT display_name FROM members WHERE member_id = ?1").bind(who.memberId).first();
			return json({ ok: true, state: "member", season, name: member?.display_name ?? null, key: await screenKey(who.memberId) });
		}
		if (WAITING.includes(held)) return json({ ok: true, state: held, season });
		const mine = await ticketState(db, held, now);
		return json({ ok: true, state: mine?.state ?? "signed_out", season, ...(mine?.state === "name" ? { email: mine.email, form: await formId(held) } : {}) });
	}
	if (request.method !== "POST") return json({ ok: false, code: "method" }, 405);
	const no = await refusePost(request, env, url);
	if (no) return no;
	const body = await smallBody(request, "form,name");
	if (!body) return json({ ok: false, code: "bad_request" }, 400);
	// The form on screen was drawn for another ticket: never this name for that account.
	if (held && !WAITING.includes(held) && body.form !== await formId(held)) return json({ ok: false, code: "changed" }, 409);
	const { status } = await submitJoin(db, { ticket: held, name: body.name, now });
	if (status === "pending") return json({ ok: true, state: "pending", season });
	if (status === "invalid_name") return json({ ok: false, code: status }, 422);
	if (status === "full") return json({ ok: false, code: status }, 503);
	return json({ ok: false, code: "expired" }, 409);
}

/** deps: { hosts?, fetch?, verifyIdToken?, now?, players? } — stand-ins for tests and the test Worker. */
export async function handleAuth(request, env, deps = {}) {
	const url = new URL(request.url);
	const hosts = deps.hosts ?? LOGIN_HOSTS;
	if (!loginEnabled(env) || !hosts.includes(url.hostname) || (url.protocol !== "https:" && !deps.allowHttp)) return json({ ok: false, code: "not_found" }, 404);
	const now = deps.now ?? Date.now();
	const db = env.MEMBERS_DB;
	const path = url.pathname;

	const member = memberJoinOpen(env);
	const back = myOpenTo(env) !== null; // is /my/ a place to come back to?
	const attempt = path === "/auth/callback" ? readAttempt(cookieValue(request, LOGIN_COOKIE), back) : null;
	// From the members' page? Read from Google's answer, since another tab may have replaced the
	// attempt; an answer that doesn't belong to the attempt is refused below either way.
	const fromMembers = back && (path === "/auth/login" ? safeNext(url.searchParams.get("next"), true) === MEMBER_NEXT
		: path === "/auth/callback" && (url.searchParams.get("state") ?? "").endsWith(MEMBER_STATE));
	const sent = attempt && (attempt.next === MEMBER_NEXT ? attempt.state + MEMBER_STATE : attempt.state);
	const given = url.searchParams.get("state");
	const ours = Boolean(sent) && typeof given === "string" && given.length === sent.length && (await sameHash(given, sent));
	const refuse = (code, status) => {
		const res = fromMembers ? toMemberPage(code, undefined, ours ? attempt.invite : null) : errorPage(code, status);
		// An answer to an older sign-in: the newer one, begun in another tab, goes on.
		if (back && attempt && !ours) res.headers.delete("Set-Cookie");
		return res;
	};

	if (path === "/auth/login" || path === "/auth/callback") {
		if (request.method !== "GET") return json({ ok: false, code: "method" }, 405);
		const limit = await loginLimit(request, fromMembers ? env.JOIN_LIMIT : env.LOGIN_LIMIT);
		if (limit !== "ok") return refuse(limit === "limited" ? "rate_limited" : "unavailable", limit === "limited" ? 429 : 503);
	}

	if (path === "/auth/login") {
		const { location, setCookie } = await startLogin({ origin: url.origin, next: url.searchParams.get("next"), clientId: env.GOOGLE_CLIENT_ID, member: back });
		return new Response(null, { status: 302, headers: { ...BASE, Location: location, "Set-Cookie": setCookie } });
	}

	if (path === "/auth/callback") {
		if (!attempt) return refuse("expired");
		if (url.searchParams.get("error")) return refuse("cancelled");
		if (!ours) return refuse("bad_request");
		const who = await googleIdentity({ code: url.searchParams.get("code"), attempt, origin: url.origin, env, deps });
		if (who.error) return refuse(who.error, 403);
		if (fromMembers) return finishMember(request, env, who, now, { join: member, invite: attempt.invite, players: deps.players });
		const raw = randomToken();
		let opened;
		try {
			const old = cookieValue(request, SESSION_COOKIE);
			opened = await openSession(db, { ...who, season: env.KICKS_CURRENT_SEASON, sessionHash: await sha256hex(raw), now, writeId: `login-${randomToken().slice(0, 22)}`,
				replaces: typeof old === "string" && old ? await sha256hex(old) : null });
		} catch {
			return errorPage("unavailable", 503);
		}
		if (opened.error) { logRefusal("roster", 0, opened.error); return errorPage(opened.error, 403); }
		const headers = new Headers({ ...BASE, Location: attempt.next });
		headers.append("Set-Cookie", clearCookie(LOGIN_COOKIE));
		headers.append("Set-Cookie", sessionCookie(raw));
		// A name form someone else left open in this browser ends here.
		if (cookieValue(request, JOIN_COOKIE)) headers.append("Set-Cookie", clearCookie(JOIN_COOKIE));
		return new Response(null, { status: 303, headers });
	}

	if (path === "/auth/logout") {
		if (request.method !== "POST") return json({ ok: false, code: "method" }, 405);
		if (!ownRequest(request, url)) return json({ ok: false, code: "forbidden" }, 403);
		try {
			await endSession(db, cookieValue(request, SESSION_COOKIE), now);
			if (member) await dropTicket(db, cookieValue(request, JOIN_COOKIE));
		} catch {
			return json({ ok: false, code: "unavailable" }, 503);
		}
		const res = json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
		if (cookieValue(request, JOIN_COOKIE)) res.headers.append("Set-Cookie", clearCookie(JOIN_COOKIE));
		return res;
	}

	// Preview: the president and vice president see the page as a member; nobody can ask to join.
	if (path === "/api/auth/join" && !member && myOpenTo(env) === "preview" && request.method === "GET") {
		const who = await previewMember(request, env, now);
		if (!who) return json({ ok: false, code: "not_found" }, 404);
		try {
			const row = await db.prepare("SELECT display_name FROM members WHERE member_id = ?1").bind(who.memberId).first();
			return json({ ok: true, state: "member", season: env.KICKS_CURRENT_SEASON, name: row?.display_name ?? null, key: await screenKey(who.memberId) });
		} catch {
			return json({ ok: false, code: "unavailable" }, 503);
		}
	}

	if ((path === "/api/auth/join" || path === "/api/auth/invite") && member) {
		try {
			return await (path === "/api/auth/join" ? handleJoin : handleInvite)(request, env, url, now);
		} catch {
			return json({ ok: false, code: "unavailable" }, 503);
		}
	}

	if (path === "/api/auth/me") {
		if (request.method !== "GET") return json({ ok: false, code: "method" }, 405);
		const season = env.KICKS_CURRENT_SEASON;
		try {
			const who = await signedInMember(request, env, now);
			if (!who) return json({ ok: true, signedIn: false });
			const actor = /^(SP|FA)\d\d$/.test(season ?? "") ? await loadActorById(rows(db), who.memberId, season) : null;
			const member = await db.prepare("SELECT display_name FROM members WHERE member_id = ?1").bind(who.memberId).first();
			return json({ ok: true, signedIn: true, memberId: who.memberId, name: member?.display_name ?? null, season: season ?? null,
				active: Boolean(actor?.active), roles: actor ? [...actor.roles].sort() : [] });
		} catch {
			return json({ ok: false, code: "unavailable" }, 503);
		}
	}

	return json({ ok: false, code: "not_found" }, 404);
}

/** Compare two values through their hashes, so the comparison takes the same time. */
async function sameHash(a, b) {
	return (await sha256hex(a)) === (await sha256hex(b));
}
