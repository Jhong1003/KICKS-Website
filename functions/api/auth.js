// Staff sign-in with Google (own sign-in, step 1): /auth/login, /auth/callback,
// /auth/logout and /api/auth/me. The rules are in src/lib/members/login.js.
//
// Runs alongside Cloudflare Access and changes nothing else yet: no other API reads
// this session. Off (404 everywhere) unless GOOGLE_CLIENT_ID (a var), GOOGLE_CLIENT_SECRET
// (a Worker secret, never in the repo) and MEMBERS_DB are all there, and only on the
// hosts it is made for. /auth/login and /auth/callback are rate limited per address
// (LOGIN_LIMIT); POST /auth/logout needs the same origin and X-Kicks-Auth: 1.
//
//   GET  /auth/login?next=/staff/   → 302 to Google (sets a 10-minute attempt cookie)
//   GET  /auth/callback?code&state  → 303 to `next` with the session cookie, or a short error page
//   POST /auth/logout               → { ok: true } and the cookie cleared
//   GET  /api/auth/me               → { ok, signedIn, memberId?, name?, season?, roles? }
import {
	loginEnabled, logRefusal, startLogin, readAttempt, googleIdentity, openSession, signedInMember, endSession,
	cookieValue, clearCookie, sessionCookie, randomToken, sha256hex, rows, LOGIN_COOKIE, SESSION_COOKIE,
} from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";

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
async function loginLimit(request, env) {
	const limiter = env.LOGIN_LIMIT;
	try {
		if (typeof limiter?.limit !== "function") return "unavailable";
		const { success } = await limiter.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
		return success === true ? "ok" : "limited";
	} catch {
		return "unavailable";
	}
}

export function isAuthPath(pathname) {
	return pathname === "/auth/login" || pathname === "/auth/callback" || pathname === "/auth/logout" || pathname === "/api/auth/me";
}

/** deps: { hosts?, fetch?, verifyIdToken?, now? } — stand-ins for tests and the test Worker. */
export async function handleAuth(request, env, deps = {}) {
	const url = new URL(request.url);
	const hosts = deps.hosts ?? LOGIN_HOSTS;
	if (!loginEnabled(env) || !hosts.includes(url.hostname) || (url.protocol !== "https:" && !deps.allowHttp)) return json({ ok: false, code: "not_found" }, 404);
	const now = deps.now ?? Date.now();
	const db = env.MEMBERS_DB;
	const path = url.pathname;

	if (path === "/auth/login" || path === "/auth/callback") {
		if (request.method !== "GET") return json({ ok: false, code: "method" }, 405);
		const limit = await loginLimit(request, env);
		if (limit !== "ok") return errorPage(limit === "limited" ? "rate_limited" : "unavailable", limit === "limited" ? 429 : 503);
	}

	if (path === "/auth/login") {
		const { location, setCookie } = await startLogin({ origin: url.origin, next: url.searchParams.get("next"), clientId: env.GOOGLE_CLIENT_ID });
		return new Response(null, { status: 302, headers: { ...BASE, Location: location, "Set-Cookie": setCookie } });
	}

	if (path === "/auth/callback") {
		const attempt = readAttempt(cookieValue(request, LOGIN_COOKIE));
		if (!attempt) return errorPage("expired");
		if (url.searchParams.get("error")) return errorPage("cancelled");
		const state = url.searchParams.get("state");
		if (typeof state !== "string" || state.length !== attempt.state.length || !(await sameHash(state, attempt.state))) return errorPage("bad_request");
		const who = await googleIdentity({ code: url.searchParams.get("code"), attempt, origin: url.origin, env, deps });
		if (who.error) return errorPage(who.error, 403);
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
		return new Response(null, { status: 303, headers });
	}

	if (path === "/auth/logout") {
		if (request.method !== "POST") return json({ ok: false, code: "method" }, 405);
		const site = request.headers.get("Sec-Fetch-Site");
		if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-Auth") !== "1" || (site && site !== "same-origin")) {
			return json({ ok: false, code: "forbidden" }, 403);
		}
		try {
			await endSession(db, cookieValue(request, SESSION_COOKIE), now);
		} catch {
			return json({ ok: false, code: "unavailable" }, 503);
		}
		return json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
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
