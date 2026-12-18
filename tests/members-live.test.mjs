// The live members routes (worker/members.js, launch step E), run in-process with stand-in
// env objects only: routing, headers, the submit limit, and that no request header,
// cookie or query opens anything. No database, network or Cloudflare account is touched.
// Run: node --test tests/members-live.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";
import { handleMembers, isMembersPath, LIVE_HOSTS } from "../worker/members.js";
import { makeSiteverify } from "../functions/api/recruit.js";
import { recoveryOpen } from "../src/lib/members/recovery.js";

const noAssets = { fetch() { throw new Error("a members path must never fall through to the static files"); } };
const base = (o = {}) => ({ ASSETS: noAssets, ...o });

test("members paths and nothing else", () => {
	for (const p of ["/api/members/admin/me", "/api/members/recovery/state", "/api/recruit/form", "/api/recruit/submit", "/api/recruit/admin/me"]) assert.ok(isMembersPath(p), p);
	for (const p of ["/api/league", "/api/finance/me", "/api/visits", "/api/membersx", "/api/recruitx/form", "/admin/recruitment/", "/apply-preview/new-player/"]) assert.equal(isMembersPath(p), false, p);
});

test("the submit limit: 429 when over, 503 when the limiter fails, on to the handler when allowed; only POST /api/recruit/submit", async () => {
	const keys = [];
	const over = { async limit({ key }) { keys.push(key); return { success: false }; } };
	// No Origin header: a request that reaches the handler is refused there with 403 forbidden,
	// so 403 shows the limiter let it through and 429/503 show it stopped it.
	const submit = () => new Request("https://kicksuiuc.com/api/recruit/submit", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.7", "Content-Type": "application/json" }, body: "{}" });
	const code = async (r) => [r.status, (await r.json()).code];
	const limited = await worker.fetch(submit(), base({ RECRUIT_SUBMIT_LIMIT: over }));
	assert.deepEqual(await code(limited), [429, "rate_limited"]);
	assert.deepEqual(keys, ["203.0.113.7"]);
	assert.equal(limited.headers.get("X-Robots-Tag"), "noindex, nofollow");
	assert.deepEqual(await code(await worker.fetch(submit(), base({ RECRUIT_SUBMIT_LIMIT: { async limit() { return { success: true }; } } }))), [403, "forbidden"], "allowed: the handler answers");
	for (const broken of [{ async limit() { throw new Error("down"); } }, { limit: "nope" }, { async limit() { return {}; } }]) {
		const r = await worker.fetch(submit(), base({ RECRUIT_SUBMIT_LIMIT: broken }));
		const [status, c] = await code(r);
		assert.ok((status === 503 && c === "unavailable") || (status === 429 && c === "rate_limited"), `a failing limiter never lets the send through (${status} ${c})`);
	}
	assert.deepEqual(await code(await worker.fetch(submit(), base())), [403, "forbidden"], "no binding (local runs): not limited");
	// The form route and other methods are never counted.
	keys.length = 0;
	await worker.fetch(new Request("https://kicksuiuc.com/api/recruit/form?season=SP27&form=new_player"), base({ RECRUIT_SUBMIT_LIMIT: over }));
	await worker.fetch(new Request("https://kicksuiuc.com/api/recruit/submit"), base({ RECRUIT_SUBMIT_LIMIT: over }));
	assert.deepEqual(keys, []);
});

test("no secret: nothing is accepted, whatever the request says", async () => {
	const req = new Request("https://kicksuiuc.com/api/recruit/submit", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://kicksuiuc.com", "X-Kicks-Recruit": "1", "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" }, body: "{}" });
	const r = await handleMembers(req, { MEMBERS_DB: {} });
	assert.equal(r.status, 503);
});

test("no request header, cookie or query signs anyone in or opens recovery", async () => {
	const env = base({ ACCESS_TEAM_DOMAIN: "https://rapid-thunder-4c50.cloudflareaccess.com", STAFF_ACCESS_AUD: "a".repeat(64), RECRUIT_ACCESS_AUD: "b".repeat(64), RECOVERY_ACCESS_AUD: "c".repeat(64), KICKS_CURRENT_SEASON: "SP27", MEMBERS_DB: {} });
	// A deadline the recovery rule itself would accept, so a 404 below means "not read", not "invalid".
	const soon = new Date(Date.now() + 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
	assert.equal(recoveryOpen(soon), true);
	const headers = { Cookie: `kicks-local-as=H; kicks-local-recovery-until=${soon}`, "Cf-Access-Authenticated-User-Email": "someone@example.org", "X-Kicks-Recruit-Admin": "1", "X-Kicks-Members-Recovery": "1", "MEMBERS_RECOVERY_UNTIL": soon };
	const q = `?MEMBERS_RECOVERY_UNTIL=${encodeURIComponent(soon)}&until=${encodeURIComponent(soon)}&as=H`;
	for (const path of ["/api/recruit/admin/me", "/api/members/admin/me", "/api/recruit/admin/whoami"]) {
		const r = await worker.fetch(new Request(`https://kicksuiuc.com${path}${q}`, { headers }), env);
		assert.equal(r.status, 401, path);
	}
	const rec = await worker.fetch(new Request(`https://kicksuiuc.com/api/members/recovery/state${q}`, { headers }), env);
	assert.equal(rec.status, 404, "recovery state closed without the deploy variable");
	const claim = await worker.fetch(new Request(`https://kicksuiuc.com/api/recruit/admin/claim${q}`, { method: "POST", headers: { ...headers, Origin: "https://kicksuiuc.com", "Content-Type": "application/json" }, body: "{}" }), env);
	assert.equal(claim.status, 404, "claim closed without the deploy variable");
	// No web recovery on the live site at all: even the deploy variable opens nothing
	// (the first president and recovery are SQL run with wrangler, d1/members_runbook.mjs).
	for (const path of ["/api/members/recovery/state", "/api/recruit/admin/claim"]) {
		const open = await worker.fetch(new Request(`https://kicksuiuc.com${path}`, { method: path.endsWith("claim") ? "POST" : "GET", headers: { Origin: "https://kicksuiuc.com" } }), { ...env, MEMBERS_RECOVERY_UNTIL: soon });
		assert.equal(open.status, 404, path);
	}
});

test("a team domain that isn't Cloudflare Access stops every members route", async () => {
	const r = await worker.fetch(new Request("https://kicksuiuc.com/api/recruit/admin/me"), base({ ACCESS_TEAM_DOMAIN: "https://example.org" }));
	assert.equal(r.status, 503);
});

test("Siteverify takes either live host and nothing else", async () => {
	const answer = (hostname) => async () => new Response(JSON.stringify({ success: true, hostname }), { headers: { "Content-Type": "application/json" } });
	for (const h of LIVE_HOSTS) assert.deepEqual(await makeSiteverify({ secret: "s", fetch: answer(h), expectedHostname: LIVE_HOSTS })("t"), { ok: true });
	for (const h of ["members-test.kicksuiuc.com", "example.com", "evil.kicksuiuc.com.example"]) {
		assert.deepEqual(await makeSiteverify({ secret: "s", fetch: answer(h), expectedHostname: LIVE_HOSTS })("t"), { ok: false, code: "invalid" }, h);
	}
	assert.deepEqual(await makeSiteverify({ secret: "s", fetch: answer("members-test.kicksuiuc.com"), expectedHostname: "members-test.kicksuiuc.com" })("t"), { ok: true }, "a single host still works");
});
