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
import { handleRecruit } from "../functions/api/recruit.js";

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

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (!LOOPBACK.has(url.hostname)) return new Response("local test only", { status: 403 });
		if (url.pathname.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: standInTurnstile });
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("not here", { status: 405 });
		try {
			return await fetch(`${PAGES}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, redirect: "manual" });
		} catch {
			return new Response("The Astro dev server is not running on 127.0.0.1", { status: 502 });
		}
	},
};
