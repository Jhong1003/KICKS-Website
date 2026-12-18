// /api/members/recovery/* — the first president and recovery (src/lib/members/recovery.js).
//
//   GET  /api/members/recovery/state        set up yet, recovery needed, the operator's view
//   POST /api/members/recovery/op           { opId, kind, … }  one operation, one batch
//
// And, for a person proving a new sign-in address during an e-mail recovery:
//   POST /api/recruit/admin/claim           keeps the hash of the signed-in address (30 min)
// It sits under the recruiting admin path so the recruiting Access app (the one the new
// address is added to) covers it; handleClaim below answers it.
//
// Routed on the live site by worker/members.js and on the test host by
// d1/members_test_worker.mjs, neither with any stand-in; on this computer the local
// Worker runs it against a local test database.
//
// Closed unless open: both answer 404 exactly like a path that doesn't exist unless the
// deploy variable MEMBERS_RECOVERY_UNTIL (deps.recoveryUntil locally) names a time ahead
// of now and at most 24 hours ahead (recoveryOpen). That is checked before anything else.
//
// Sign-in: by default the Cloudflare Access JWT checked with accessEmail from league.js
// against the recovery path's own Access app (env.RECOVERY_ACCESS_AUD; its allow list
// holds the recovery operator only), with no local stand-in; the claim uses the
// recruiting app's env.RECRUIT_ACCESS_AUD. The local Worker passes deps.signedInEmail
// instead. Signing in to the staff or recruiting app opens nothing here. Who the
// operator is comes only from recovery_state, never from the request. Every POST: same
// origin, X-Kicks-Members-Recovery: 1 (X-Kicks-Recruit-Admin: 1 for the claim),
// Sec-Fetch-Site same-origin when sent, JSON, at most RECOVERY_MAX_BYTES. Every answer is
// no-store.
import { accessEmail } from "./league.js";
import { readLimited } from "./recruit.js";
import { SEASON_RE } from "../../src/lib/members/ops.js";
import { recoveryOpen, loadOperator, readRecovery, runRecovery, claimAddress } from "../../src/lib/members/recovery.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);

export const RECOVERY_MAX_BYTES = 4096;
const PREFIX = "/api/members/recovery/";

/** HTTP answer for each runRecovery status. */
const OUTCOME = {
	applied: 200, done_before: 200,
	invalid: [400, "bad_request"], not_found: [404, "not_found"], conflict: [409, "conflict"], stale: [409, "stale"],
	initialized: [409, "initialized"], presidents_exist: [409, "presidents_exist"], not_initialized: [409, "not_initialized"],
	not_operator: [403, "no_permission"], email_taken: [409, "email_taken"], already: [409, "already"], not_held: [409, "not_held"],
	inactive: [409, "inactive"], no_email: [409, "no_email"], last_president: [409, "last_president"], self: [422, "self"],
	no_claim: [409, "no_claim"], not_needed: [409, "not_needed"], no_president: [409, "no_president"], no_signin: [409, "no_signin"],
};

const recoveryAccess = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.RECOVERY_ACCESS_AUD }, null);
const recruitAccess = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.RECRUIT_ACCESS_AUD }, null);

/** The recovery app must be its own: an audience shared with the staff or recruiting app would let their sign-ins in here. */
const ownAudience = (env) => Boolean(env?.RECOVERY_ACCESS_AUD) && env.RECOVERY_ACCESS_AUD !== env?.STAFF_ACCESS_AUD && env.RECOVERY_ACCESS_AUD !== env?.RECRUIT_ACCESS_AUD;

const isOpen = (env, deps) => recoveryOpen(deps.recoveryUntil ?? env?.MEMBERS_RECOVERY_UNTIL, deps.now ? deps.now() : Date.now());

async function readBody(request, url, header) {
	if (request.headers.get("Origin") !== url.origin || request.headers.get(header) !== "1") return { error: refuse(403, "forbidden") };
	if (!/^application\/json(\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return { error: refuse(415, "bad_request") };
	const read = await readLimited(request, RECOVERY_MAX_BYTES);
	if (read.error === "too_large") return { error: refuse(413, "too_large") };
	if (read.error) return { error: refuse(400, "bad_request") };
	let body;
	try { body = JSON.parse(read.text); } catch { return { error: refuse(400, "bad_request") }; }
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: refuse(400, "bad_request") };
	return { body };
}

/** POST /api/recruit/admin/claim: the signed-in address proves itself. No roles needed. */
export async function handleClaim(request, env, deps = {}) {
	if (!isOpen(env, deps)) return refuse(404, "not_found");
	if (request.method !== "POST") return refuse(405, "method");
	try {
		const url = new URL(request.url);
		const site = request.headers.get("Sec-Fetch-Site");
		if (site && site !== "same-origin") return refuse(403, "forbidden");
		const read = await readBody(request, url, "X-Kicks-Recruit-Admin");
		if (read.error) return read.error;
		if (Object.keys(read.body).length) return refuse(400, "bad_request");
		const db = env?.MEMBERS_DB;
		if (!db) return refuse(503, "unavailable");
		const email = await (deps.signedInEmail ?? recruitAccess)(request, env);
		if (!email) return refuse(401, "signed_out");
		const result = await claimAddress(db, email);
		return result === "saved" ? json({ ok: true, email }) : refuse(409, "used");
	} catch {
		return refuse(503, "unavailable");
	}
}

/** Routes /api/members/recovery/*. deps: { signedInEmail?, roleSeason?, recoveryUntil?, now? }. */
export async function handleMembersRecovery(request, env, deps = {}) {
	const url = new URL(request.url);
	const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
	const routes = { state: ["GET"], op: ["POST"] };
	// Closed = the same answer as a path that isn't there, whatever the path or method.
	if (!isOpen(env, deps) || !route || !Object.hasOwn(routes, route)) return refuse(404, "not_found");
	if (!routes[route].includes(request.method)) return refuse(405, "method");
	try {
		const site = request.headers.get("Sec-Fetch-Site");
		if (site && site !== "same-origin") return refuse(403, "forbidden");
		let body = null;
		if (request.method === "POST") {
			const read = await readBody(request, url, "X-Kicks-Members-Recovery");
			if (read.error) return read.error;
			body = read.body;
		}
		const db = env?.MEMBERS_DB;
		const current = deps.roleSeason ?? env?.KICKS_CURRENT_SEASON;
		if (!db || !SEASON_RE.test(current ?? "")) return refuse(503, "unavailable");
		if (!deps.signedInEmail && !ownAudience(env)) return refuse(503, "unavailable");
		const email = await (deps.signedInEmail ?? recoveryAccess)(request, env);
		if (!email) return refuse(401, "signed_out");
		const operator = await loadOperator(db, email);
		// Before the first registration anyone the recovery Access app lets in may make it;
		// after it, only the operator gets anything here.
		if (operator.initialized && !operator.isOperator) return refuse(403, "no_permission");

		if (route === "state") {
			if (!operator.initialized) return json({ ok: true, initialized: false, current, email });
			return json({ ok: true, email, ...(await readRecovery(db, current)) });
		}
		const result = await runRecovery(db, body, { operator, email, current });
		const out = OUTCOME[result.status] ?? [503, "unavailable"];
		if (out === 200) return json({ ok: true, ...result, result: result.status });
		return refuse(out[0], out[1]);
	} catch {
		return refuse(503, "unavailable");
	}
}
