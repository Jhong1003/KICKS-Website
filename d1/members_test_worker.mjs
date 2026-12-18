// The members TEST environment's Worker (wrangler.members-test-remote.jsonc), at
// members-test.kicksuiuc.com only. It serves the recruiting and members APIs and the
// test build of the application and recruiting screens (astro.members-test.config.mjs),
// and nothing else.
//
// Unlike the local Worker (d1/recruit_local_worker.mjs) it has NO stand-ins. There is no
// Cloudflare Access in front of it any more: staff sign in with Google
// (functions/api/auth.js, on the test host only, with the test Worker's own
// GOOGLE_CLIENT_SECRET and LOGIN_LIMIT; off (404) unless GOOGLE_CLIENT_ID and the secret
// are both set), and without that session every staff API refuses. Turnstile is the real
// Siteverify with the TURNSTILE_SECRET secret (none set = nothing is accepted). Like the
// live site it has no web recovery (/admin/recovery/, /api/members/recovery/*,
// /api/recruit/admin/claim are 404). No cookie or header chooses who is signed in.
// tests/members-test-env.test.mjs checks that.
import { handleRecruit, makeSiteverify } from "../functions/api/recruit.js";
import { receiptAfterSaved } from "../src/lib/application/receipt-mail.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleAuth, isAuthPath } from "../functions/api/auth.js";

export const TEST_HOST = "members-test.kicksuiuc.com";
/** The pages of the test build that are served; everything else is not here. */
const PAGES = ["/apply-preview/", "/admin/recruitment/"];
/** Files the pages load (scripts, styles, fonts, images, the 404 page). */
const FILES = /^\/(_astro\/[\w.-]+|[\w.-]+\.(css|js|woff2?|svg|png|webp|jpg|ico|webmanifest)|404\.html)$/;

const notHere = () => new Response("not here", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** Every answer: never indexed, never framed. */
function finish(response) {
	const out = new Response(response.body, response);
	out.headers.set("X-Robots-Tag", "noindex, nofollow");
	out.headers.set("X-Frame-Options", "DENY");
	return out;
}

function turnstile(env) {
	if (typeof env.TURNSTILE_SECRET !== "string" || !env.TURNSTILE_SECRET) return undefined;
	return makeSiteverify({ secret: env.TURNSTILE_SECRET, fetch: (...a) => fetch(...a), expectedHostname: TEST_HOST });
}

/** Access signing keys come from ACCESS_TEAM_DOMAIN: a Cloudflare Access team only (the guard pins which). */
const ACCESS_TEAM = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;

export async function route(request, env, ctx) {
	const url = new URL(request.url);
	if (url.hostname !== TEST_HOST) return notHere();
	const p = url.pathname;
	if (isAuthPath(p)) return handleAuth(request, env, { hosts: [TEST_HOST] });
	if (p.startsWith("/api/") && env.ACCESS_TEAM_DOMAIN && !ACCESS_TEAM.test(env.ACCESS_TEAM_DOMAIN)) {
		return new Response(JSON.stringify({ ok: false, code: "unavailable" }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
	}
	if (p.startsWith("/api/members/admin/")) return handleMembersAdmin(request, env);
	// No web recovery here, as on the live site: /api/members/recovery/* falls through to 404
	// below and /api/recruit/admin/claim is not a recruiting admin route.
	if (p === "/api/recruit/admin/whoami") return handleWhoami(request, env);
	if (p.startsWith("/api/recruit/admin/")) return handleRecruitAdmin(request, env);
	if (p.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: turnstile(env), afterSaved: receiptAfterSaved(env, ctx) });
	if (p.startsWith("/api/")) return notHere();
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("not here", { status: 405 });
	if (PAGES.some((prefix) => p.startsWith(prefix)) || FILES.test(p)) return env.ASSETS.fetch(request);
	return notHere();
}

export default {
	async fetch(request, env, ctx) {
		return finish(await route(request, env, ctx));
	},
};
