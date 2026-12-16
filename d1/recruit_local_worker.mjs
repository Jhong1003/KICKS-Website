// Local only: the application form's server side (functions/api/recruit.js) on this
// computer, for d1/recruit_concurrency_test.mjs. Run through wrangler.recruit-test.jsonc
// (a throwaway local D1, placeholder id) on 127.0.0.1 only; d1/local_guard.mjs
// (RECRUIT_TARGET) refuses anything else. Never deployed, and never imported by
// worker/index.js: the live Worker has no /api/recruit route.
//
// Turnstile is a stand-in here and only here — it never calls Cloudflare. The token
// decides the answer: "pass" passes, "fail" fails, "dup" is "already used", "down" is
// "can't reach Turnstile", "wait-<ms>" passes after that many milliseconds (to make
// two requests overlap).
import { handleRecruit } from "../functions/api/recruit.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

async function standInTurnstile(token) {
	const wait = /^wait-(\d{1,5})$/.exec(token);
	if (wait) {
		await new Promise((r) => setTimeout(r, Math.min(Number(wait[1]), 15000)));
		return { ok: true };
	}
	if (token === "pass") return { ok: true };
	if (token === "dup") return { ok: false, code: "duplicate" };
	if (token === "down") return { ok: false, code: "unavailable" };
	return { ok: false, code: "invalid" };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (!LOOPBACK.has(url.hostname)) return new Response("local test only", { status: 403 });
		if (url.pathname.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: standInTurnstile });
		return new Response("not found", { status: 404 });
	},
};
