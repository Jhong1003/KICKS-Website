// The members, recruiting and recovery APIs on the live site (kicksuiuc.com and www),
// routed in the same order and to the same handlers as the test Worker
// (d1/members_test_worker.mjs). No stand-ins: sign-in is the real Cloudflare Access
// token, checked by each handler against its own app's audience (STAFF_ACCESS_AUD,
// RECRUIT_ACCESS_AUD, RECOVERY_ACCESS_AUD); Turnstile is the real Siteverify with the
// TURNSTILE_SECRET secret (none set = nothing is accepted); the recovery path opens only
// through the deploy variable MEMBERS_RECOVERY_UNTIL. No cookie or header chooses who is
// signed in or opens anything. tests/members-live.test.mjs checks that.
import { handleRecruit, makeSiteverify } from "../functions/api/recruit.js";
import { receiptAfterSaved } from "../src/lib/application/receipt-mail.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleClaim, handleMembersRecovery } from "../functions/api/members-recovery.js";

/** The hosts the live Turnstile widget is made for; Siteverify must name one of them. */
export const LIVE_HOSTS = ["kicksuiuc.com", "www.kicksuiuc.com"];
/** Access signing keys come from ACCESS_TEAM_DOMAIN: a Cloudflare Access team only. */
const ACCESS_TEAM = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;

const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** Whether this path belongs to the members APIs (the Worker runs first for these). */
export function isMembersPath(pathname) {
	return pathname.startsWith("/api/members/") || pathname.startsWith("/api/recruit/");
}

function turnstile(env) {
	if (typeof env.TURNSTILE_SECRET !== "string" || !env.TURNSTILE_SECRET) return undefined;
	return makeSiteverify({ secret: env.TURNSTILE_SECRET, fetch: (...a) => fetch(...a), expectedHostname: LIVE_HOSTS });
}

/**
 * A modest per-address limit on sending an application (RECRUIT_SUBMIT_LIMIT, Workers
 * Rate Limiting; approximate, counted per Cloudflare location). The address is only the
 * counter's key: it is not stored or logged here. "limited" = 429, which the page treats
 * like a lost answer (the same request may be sent again); "unavailable" = the limiter
 * failed, and the send is refused (503) rather than let through unlimited. Without the
 * binding (local runs, in-process tests) nothing is limited; the live config has it
 * (tests/worker.test.mjs).
 */
async function submitLimit(request, env) {
	const limiter = env.RECRUIT_SUBMIT_LIMIT;
	if (!limiter) return "ok";
	try {
		if (typeof limiter.limit !== "function") return "unavailable";
		const key = request.headers.get("CF-Connecting-IP") || "unknown";
		const { success } = await limiter.limit({ key });
		return success === true ? "ok" : "limited";
	} catch {
		return "unavailable";
	}
}

async function route(request, env, ctx) {
	const p = new URL(request.url).pathname;
	if (env.ACCESS_TEAM_DOMAIN && !ACCESS_TEAM.test(env.ACCESS_TEAM_DOMAIN)) return json({ ok: false, code: "unavailable" }, 503);
	if (p.startsWith("/api/members/admin/")) return handleMembersAdmin(request, env);
	if (p.startsWith("/api/members/recovery/")) return handleMembersRecovery(request, env);
	if (p === "/api/recruit/admin/claim") return handleClaim(request, env);
	if (p === "/api/recruit/admin/whoami") return handleWhoami(request, env);
	if (p.startsWith("/api/recruit/admin/")) return handleRecruitAdmin(request, env);
	if (p === "/api/recruit/submit" && request.method === "POST") {
		const limit = await submitLimit(request, env);
		if (limit === "limited") return json({ ok: false, code: "rate_limited" }, 429);
		if (limit === "unavailable") return json({ ok: false, code: "unavailable" }, 503);
	}
	if (p.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: turnstile(env), afterSaved: receiptAfterSaved(env, ctx) });
	return json({ ok: false, code: "not_found" }, 404);
}

/** Every members answer: never indexed, never framed. */
export async function handleMembers(request, env, ctx) {
	const response = await route(request, env, ctx);
	const out = new Response(response.body, response);
	out.headers.set("X-Robots-Tag", "noindex, nofollow");
	out.headers.set("X-Frame-Options", "DENY");
	return out;
}
