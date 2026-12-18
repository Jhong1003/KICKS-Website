// /api/recruit/* — the application form's server side (Application B-1).
//
//   GET  /api/recruit/form?season=SP27&form=new_player   the form to show (no personal data)
//   POST /api/recruit/submit                             one application
//
// Routed on the live site by worker/members.js (with the real Siteverify, see
// makeSiteverify, and a per-address limit on sending), on the test host by
// d1/members_test_worker.mjs, and on this computer by the local Worker with a stand-in
// Turnstile check against a local test database.
//
// handleRecruit needs the database (env.MEMBERS_DB) and a Turnstile verifier passed
// in as deps.verifyTurnstile; there is no built-in or default one, so without it
// nothing is accepted (503). makeSiteverify builds the real one around fetch.
//
// POST checks before anything is read: same origin, X-Kicks-Recruit: 1, Sec-Fetch-Site
// same-origin when sent (blocks cross-site forms/fetches, not a determined caller
// forging headers), JSON, and at most MAX_BODY_BYTES — refused from Content-Length
// before reading, and counted while reading, so a missing or wrong Content-Length
// changes nothing. Answers are never echoed back or logged.
import { getForm, submitApplication } from "../../src/lib/application/submit.js";
import { MAX_BODY_BYTES } from "../../src/lib/application/definition.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status) => Response.json(body, { status, headers: HEADERS });

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * The request body as text, read up to `limit` bytes. { text } | { error: "too_large" |
 * "bad_request" }. Stops reading at the first byte over the limit.
 */
export async function readLimited(request, limit = MAX_BODY_BYTES) {
	const declared = request.headers.get("Content-Length");
	if (declared !== null) {
		if (!/^\d{1,12}$/.test(declared)) return { error: "bad_request" };
		if (Number(declared) > limit) return { error: "too_large" };
	}
	if (!request.body) return { text: "" };
	const reader = request.body.getReader();
	const chunks = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => {});
			return { error: "too_large" };
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
	try {
		return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
	} catch {
		return { error: "bad_request" };
	}
}

/**
 * The real Turnstile check (Siteverify), for later. remoteip is not sent (no IP is
 * collected). idempotencyKey (from submit.js, per request key and token) lets the
 * same token be checked again after a network failure. A Cloudflare test secret
 * always answers with hostname example.com, so expectedHostname can only be used
 * with a real key. expectedHostname is one host or a list (the live site answers on
 * kicksuiuc.com and www.kicksuiuc.com).
 */
export function makeSiteverify({ secret, fetch: fetchImpl, timeoutMs = 5000, expectedHostname } = {}) {
	if (typeof secret !== "string" || !secret || typeof fetchImpl !== "function") throw new Error("makeSiteverify needs a secret and fetch");
	return async (token, { idempotencyKey } = {}) => {
		const form = new URLSearchParams({ secret, response: token });
		if (idempotencyKey) form.set("idempotency_key", idempotencyKey);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let data;
		try {
			const res = await fetchImpl(SITEVERIFY_URL, { method: "POST", body: form, signal: controller.signal });
			if (!res.ok) return { ok: false, code: "unavailable" };
			data = await res.json();
		} catch {
			return { ok: false, code: "unavailable" };
		} finally {
			clearTimeout(timer);
		}
		if (data?.success === true) {
			if (expectedHostname && ![].concat(expectedHostname).includes(data.hostname)) return { ok: false, code: "invalid" };
			return { ok: true };
		}
		const codes = Array.isArray(data?.["error-codes"]) ? data["error-codes"] : [];
		if (codes.includes("timeout-or-duplicate")) return { ok: false, code: "duplicate" };
		if (codes.includes("internal-error")) return { ok: false, code: "unavailable" };
		return { ok: false, code: "invalid" };
	};
}

/** Routes /api/recruit/form and /api/recruit/submit. */
export async function handleRecruit(request, env, deps = {}) {
	const url = new URL(request.url);
	try {
		const db = env?.MEMBERS_DB;
		if (url.pathname === "/api/recruit/form") {
			if (request.method !== "GET") return json({ ok: false, code: "method" }, 405);
			if (!db) return json({ ok: false, code: "unavailable" }, 503);
			const r = await getForm(db, url.searchParams.get("season"), url.searchParams.get("form"));
			return json(r.body, r.status);
		}
		if (url.pathname !== "/api/recruit/submit") return json({ ok: false, code: "not_found" }, 404);
		if (request.method !== "POST") return json({ ok: false, code: "method" }, 405);
		const site = request.headers.get("Sec-Fetch-Site");
		if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-Recruit") !== "1" || (site && site !== "same-origin")) {
			return json({ ok: false, code: "forbidden" }, 403);
		}
		if (!/^application\/json(\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return json({ ok: false, code: "bad_request" }, 415);
		if (!db || typeof deps.verifyTurnstile !== "function") return json({ ok: false, code: "unavailable" }, 503);
		const read = await readLimited(request);
		if (read.error === "too_large") return json({ ok: false, code: "too_large" }, 413);
		if (read.error) return json({ ok: false, code: "bad_request" }, 400);
		let body;
		try {
			body = JSON.parse(read.text);
		} catch {
			return json({ ok: false, code: "bad_request" }, 400);
		}
		const r = await submitApplication(db, body, deps);
		// The receipt e-mail, after the answer is decided (worker/members.js passes it, run
		// with waitUntil); it never changes the answer.
		if (r.status === 200 && typeof deps.afterSaved === "function") {
			try {
				deps.afterSaved(r.body.reference);
			} catch {
				/* the receipt never changes the answer */
			}
		}
		return json(r.body, r.status);
	} catch {
		return json({ ok: false, code: "unavailable" }, 503);
	}
}
