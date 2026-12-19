// Local only: the application form's server side (functions/api/recruit.js) on this
// computer, for d1/recruit_concurrency_test.mjs, d1/recruit_dev.mjs and the B-2 browser
// test. Run through wrangler.recruit-test.jsonc (a throwaway local D1, placeholder id)
// on 127.0.0.1 only; d1/local_guard.mjs (RECRUIT_TARGET) refuses anything else. Never
// deployed, and never imported by worker/index.js: the live Worker has no /api/recruit
// route.
//
// Every other GET is passed to the Astro dev server on this computer (127.0.0.1:4321),
// so the application page and /api/recruit come from one address, as they would live.
//
// Turnstile is a stand-in here and only here — it never calls Cloudflare. The token
// decides the answer: "pass" and Cloudflare's test token "XXXX.DUMMY.TOKEN.XXXX" (what
// the public test site key gives) pass, "fail" fails, "dup" is "already used", "down"
// is "can't reach Turnstile", "wait-<ms>" passes after that many milliseconds (to make
// two requests overlap).
//
// The recruiting admin API (/api/recruit/admin/*, functions/api/recruit-admin.js) runs
// here with a stand-in sign-in, on loopback only and in this file only: the cookie
// `kicks-local-as` (set by the local admin page's switcher) names one of the made-up
// people d1/recruit_dev.mjs puts in the local test database — <code>@example.test — and
// "NONE" means signed out. No cookie = the made-up president. The semester whose roles
// count is the recruiting semester in src/data/recruitment.json.
//
// The president's staff operations (/api/members/admin/*, functions/api/members-admin.js)
// and the address check (/api/recruit/admin/whoami) run here the same way, with the same
// stand-in sign-in. The 회원 tab's players are made up too (d1/local_members.mjs): no
// league database here.
//
// The first president and recovery (/api/members/recovery/*, functions/api/
// members-recovery.js) and the address claim (/api/recruit/admin/claim) run here too,
// with the same stand-in sign-in. The deploy variable MEMBERS_RECOVERY_UNTIL has a
// stand-in of its own here and only here: the cookie `kicks-local-recovery-until` (a UTC
// time, set by the local recovery page's "시험: 복구 경로 열기"). No cookie = closed,
// exactly as live without the variable; the same 24-hour limit applies to it.
import { handleRecruit } from "../functions/api/recruit.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleMembersRecovery, handleClaim } from "../functions/api/members-recovery.js";
import { LOCAL_PLAYERS } from "./local_members.mjs";
import recruitment from "../src/data/recruitment.json";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The Astro dev server on this computer (`astro dev --host 127.0.0.1 --port 4321`). */
const PAGES = "http://127.0.0.1:4321";

async function standInTurnstile(token) {
	const wait = /^wait-(\d{1,5})$/.exec(token);
	if (wait) {
		await new Promise((r) => setTimeout(r, Math.min(Number(wait[1]), 15000)));
		return { ok: true };
	}
	if (token === "pass" || token === "XXXX.DUMMY.TOKEN.XXXX") return { ok: true };
	if (token === "dup") return { ok: false, code: "duplicate" };
	if (token === "down") return { ok: false, code: "unavailable" };
	return { ok: false, code: "invalid" };
}

/** The made-up person the local admin page is signed in as (stand-in for Access). */
function localSignIn(request) {
	const match = /(?:^|;\s*)kicks-local-as=([A-Z]{1,8})(?:;|$)/.exec(request.headers.get("Cookie") ?? "");
	const code = match ? match[1] : "H";
	return code === "NONE" ? null : `${code.toLowerCase()}@example.test`;
}

/** The stand-in for MEMBERS_RECOVERY_UNTIL (undefined = closed). */
function localRecoveryUntil(request) {
	return /(?:^|;\s*)kicks-local-recovery-until=([0-9T:.\-Z]{1,30})(?:;|$)/.exec(request.headers.get("Cookie") ?? "")?.[1];
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (!LOOPBACK.has(url.hostname)) return new Response("local test only", { status: 403 });
		if (url.pathname.startsWith("/api/members/admin/")) return handleMembersAdmin(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season, players: LOCAL_PLAYERS });
		if (url.pathname.startsWith("/api/members/recovery/")) {
			return handleMembersRecovery(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season, recoveryUntil: localRecoveryUntil(request) });
		}
		if (url.pathname === "/api/recruit/admin/claim") return handleClaim(request, env, { signedInEmail: localSignIn, recoveryUntil: localRecoveryUntil(request) });
		if (url.pathname === "/api/recruit/admin/whoami") return handleWhoami(request, env, { signedInEmail: localSignIn });
		if (url.pathname.startsWith("/api/recruit/admin/")) return handleRecruitAdmin(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season });
		if (url.pathname.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: standInTurnstile });
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("not here", { status: 405 });
		try {
			return await fetch(`${PAGES}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, redirect: "manual" });
		} catch {
			return new Response("The Astro dev server is not running on 127.0.0.1", { status: 502 });
		}
	},
};
