// The first president and recovery end to end on this computer: the recovery page
// (/admin/recovery/) and the recruiting admin page's recovery sections, through the
// local recruitment Worker (wrangler dev on 127.0.0.1:8798) against wrangler's local D1,
// in Chrome via Playwright. Made-up people (<code>@example.test) only; sign-in and the
// opening of the path are the local Worker's stand-ins (cookies kicks-local-as and
// kicks-local-recovery-until).
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-recovery.browser.mjs
//
// Same local guard as the other recruitment scripts (d1/local_guard.mjs): the throwaway
// local database (wiped at the start and the end), loopback only, no Cloudflare
// credentials.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { checkLocalOnly, RECRUIT_TARGET, RECRUIT_ENV, RECRUIT_LOCAL_ARGS, recruitDevArgs } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
for (const k of Object.keys(process.env)) if (!(k in RECRUIT_ENV)) delete process.env[k];
Object.assign(process.env, RECRUIT_ENV);

const WRANGLER = "node_modules/.bin/wrangler";
const ASTRO = "node_modules/.bin/astro";
const SEASON = JSON.parse(fs.readFileSync("src/data/recruitment.json", "utf8")).season;
const BASE = "http://127.0.0.1:8798";
const RECOVERY = `${BASE}/admin/recovery/`;
const ADMIN = `${BASE}/admin/recruitment/`;
const SHOTS = "/tmp/members-recovery-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const portFree = (port) => new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => s.close(() => r(true))); });
for (const p of [4321, 8798]) if (!(await portFree(p))) { console.error(`port ${p} is in use (stop the other server first)`); process.exit(1); }

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const count = (table, where = "1") => sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;

// No president at all: the first one comes from the recovery page.
const PEOPLE = { V: ["V"], MM: ["MM"], MEMBER: [] };
const id = (code) => `M_TEST${code.padEnd(12, "0")}`;

// ── Local database ─────────────────────────────────────────────────────────────────
fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
{
	const { getPlatformProxy } = await import("wrangler");
	const { seedRecruitment } = await import("../src/lib/application/definition.js");
	const { createMember, grantRole } = await import("../src/lib/members/writes.js");
	const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${RECRUIT_TARGET.persist}/v3` } });
	const db = proxy.env.MEMBERS_DB;
	await seedRecruitment(db, SEASON);
	const run = (pairs) => db.batch(pairs.map(([s, p]) => db.prepare(s).bind(...p)));
	const at = new Date().toISOString();
	let n = 0;
	for (const [code, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: id(code), displayName: `Test ${code}`, email: `${code.toLowerCase()}@example.test`, season: SEASON, by: "setup", at, writeId: `t${++n}` }));
		for (const role of roles) await run(grantRole({ memberId: id(code), season: SEASON, role, by: "setup", at, writeId: `t${++n}` }));
	}
	await proxy.dispose();
}

// ── Servers ────────────────────────────────────────────────────────────────────────
const astroEnv = { ...RECRUIT_ENV, ASTRO_TELEMETRY_DISABLED: "1" };
const pages = spawn(ASTRO, ["dev", "--host", "127.0.0.1", "--port", "4321"], { stdio: ["ignore", "ignore", "ignore"], env: astroEnv, detached: true });
const worker = spawn(WRANGLER, recruitDevArgs(8798), { stdio: ["ignore", "ignore", "ignore"], env: RECRUIT_ENV, detached: true });
const stopAll = () => {
	for (const p of [pages, worker]) { try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ } }
	try { execFileSync(ASTRO, ["dev", "stop"], { stdio: "ignore", env: astroEnv }); } catch { /* not running */ }
};
for (let i = 0; i < 240; i++) {
	try { if ((await fetch(RECOVERY)).ok && (await fetch(ADMIN)).ok && (await fetch(`${BASE}/api/recruit/form?season=${SEASON}&form=new_player`)).ok) break; } catch { /* starting */ }
	await new Promise((r) => setTimeout(r, 500));
}

const outside = [], consoleLines = [], failed = [];
let browser;
const results = [];
const ok = (name) => { results.push(name); console.log(`ok - ${name}`); };
const inHours = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();

/** A page signed in as `code`, the path open for `hours` (0 = closed). */
async function open(url, code, hours, viewport = { width: 1280, height: 900 }) {
	const context = await browser.newContext({ viewport, locale: "ko-KR" });
	const cookies = [{ name: "kicks-local-as", value: code, url: BASE }];
	if (hours) cookies.push({ name: "kicks-local-recovery-until", value: inHours(hours), url: BASE });
	await context.addCookies(cookies);
	await context.route("**/*", (route) => {
		const u = route.request().url();
		if (!/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(u)) { outside.push(u); return route.abort(); }
		return route.continue();
	});
	const page = await context.newPage();
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") consoleLines.push(m.text()); });
	page.on("pageerror", (e) => consoleLines.push(String(e)));
	// recovery_needed is a 503 on purpose (checked below); anything else 5xx is a failure.
	page.on("response", async (r) => {
		if (r.status() < 500) return;
		const code = r.status() === 503 ? (await r.json().catch(() => ({}))).code : null;
		if (code !== "recovery_needed") failed.push(`${r.status()} ${r.url()}`);
	});
	await page.goto(url);
	if (url === RECOVERY) {
		await page.waitForFunction(() => !document.getElementById("rc-error").hidden || !document.getElementById("rc-first").hidden || !document.getElementById("rc-main").hidden);
	} else {
		await page.waitForFunction(() => !document.getElementById("ra-body").hidden || !document.getElementById("ra-error").hidden);
	}
	return { context, page };
}
async function run(page, { kind, target, reason = "unreachable", evidence = ["in_person"], email }) {
	await page.selectOption("#rc-kind", kind);
	if (kind !== "resume") {
		await page.selectOption("#rc-target", target);
		await page.selectOption("#rc-reason", reason);
		for (const box of await page.locator('input[name="rc-ev"]').all()) await box.setChecked(evidence.includes(await box.getAttribute("value")));
	}
	if (email) await page.fill("#rc-email", email);
	await page.evaluate(() => { document.getElementById("rc-msg").textContent = ""; });
	await page.click("#rc-go");
	await page.click("#rc-go");
	await page.waitForFunction(() => !/보내는 중/.test(document.getElementById("rc-msg").textContent) && document.getElementById("rc-msg").textContent);
	return page.textContent("#rc-msg");
}

try {
	browser = await chromium.launch({ channel: "chrome", headless: true });

	// ── Closed unless opened ───────────────────────────────────────────────────────
	for (const hours of [0, 25]) {
		const { context, page } = await open(RECOVERY, "OP", hours);
		assert.match(await page.textContent("#rc-error"), /복구 경로가 닫혀/, `${hours}h`);
		assert.equal(await page.locator("#rc-first").isHidden(), true);
		const s = await page.evaluate(async () => (await fetch("/api/members/recovery/state", { cache: "no-store" })).status);
		assert.equal(s, 404);
		await context.close();
	}
	ok("closed (no opening, or one more than 24 hours ahead): the page says so and the API answers 404");

	// ── First registration ─────────────────────────────────────────────────────────
	{
		const { context, page } = await open(RECOVERY, "OP", 2, { width: 390, height: 844 });
		await page.waitForSelector("#rc-first:not([hidden])");
		assert.equal(await page.textContent("#rc-first-email"), "op@example.test");
		await page.fill("#rc-first-name", "Test OP");
		await page.click("#rc-first-go");
		assert.equal(count("members", "display_name = 'Test OP'"), 0, "one tap asks again; nothing yet");
		await page.click("#rc-first-go");
		await page.waitForSelector("#rc-main:not([hidden])");
		assert.equal(await page.textContent("#rc-presidents"), "1명");
		assert.equal(count("recovery_state"), 1);
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert.ok(overflow <= 1, `no sideways scroll on a phone (${overflow}px)`);
		await page.screenshot({ path: `${SHOTS}/recovery-phone.png`, fullPage: true });
		await context.close();
	}
	ok("first registration on a phone: the signed-in address, two taps, then the operator is this semester's president");
	const OP = sql("SELECT operator_member AS m FROM recovery_state")[0].m;

	// ── Only the operator ──────────────────────────────────────────────────────────
	for (const code of ["V", "MEMBER"]) {
		const { context, page } = await open(RECOVERY, code, 2);
		assert.match(await page.textContent("#rc-error"), /복구 담당자만/, code);
		await context.close();
	}
	{
		const { context, page } = await open(RECOVERY, "NOBODY", 2);
		assert.match(await page.textContent("#rc-error"), /복구 담당자만/, "a second first registration is not offered");
		assert.equal(await page.locator("#rc-first").isHidden(), true);
		await context.close();
	}
	ok("after setup the vice president, a member and anyone else get nothing; no second first registration is offered");

	// ── H, lockout, resume ─────────────────────────────────────────────────────────
	{
		const { context, page } = await open(RECOVERY, "OP", 2);
		assert.match(await run(page, { kind: "grant_h", target: OP }), /본인에게는/);
		assert.match(await run(page, { kind: "grant_h", target: id("V"), evidence: [] }), /입력이 올바르지/);
		assert.match(await run(page, { kind: "grant_h", target: id("V") }), /완료/);
		await page.waitForFunction(() => document.getElementById("rc-presidents").textContent === "2명");
		assert.match(await run(page, { kind: "revoke_h", target: id("V") }), /완료/);
		assert.match(await run(page, { kind: "revoke_h", target: OP }), /본인에게는/);
		assert.match(await run(page, { kind: "lockout", target: OP, reason: "compromised" }), /본인에게는/);
		assert.match(await run(page, { kind: "grant_h", target: id("V"), reason: "no_successor" }), /완료/);
		// The operator's own H goes the ordinary way (a staff operation; set directly here).
		sql(`UPDATE role_grants SET revoked_at = '${new Date().toISOString()}', revoked_by = 'setup' WHERE member_id = '${OP}' AND role = 'H' AND revoked_at IS NULL`);
		assert.match(await run(page, { kind: "revoke_h", target: id("V") }), /마지막 회장/);
		assert.match(await run(page, { kind: "lockout", target: id("V"), reason: "compromised" }), /완료/);
		await page.waitForFunction(() => /복구 필요/.test(document.getElementById("rc-needs").textContent));
		assert.equal(await page.textContent("#rc-presidents"), "0명");
		assert.equal(count("recovery_operations", "kind = 'lockout' AND presidents_after = 0"), 1);
		await context.close();
	}
	ok("giving H (never to the operator, never without evidence), nothing on the operator's own H, keeping the last president, then an emergency lockout to none");

	{
		const { context, page } = await open(ADMIN, "MM", 0);
		assert.match(await page.textContent("#ra-error"), /복구가 필요한 상태/);
		assert.equal(await page.locator("#ra-body").isHidden(), true);
		await page.click("#ra-signin-check");
		await page.waitForFunction(() => document.getElementById("ra-signin-msg").textContent);
		assert.match(await page.textContent("#ra-signin-msg"), /회장만/, "not a president: nothing recorded");
		assert.equal(await page.locator("#ra-claim").isHidden(), false, "the address claim (part of recovery) stays offered");
		await context.close();
	}
	assert.equal(count("recovery_signins"), 0);
	ok("while recovery is needed the recruiting page is locked for everyone; a non-president's sign-in check records nothing");

	{
		const { context, page } = await open(RECOVERY, "OP", 2);
		assert.match(await run(page, { kind: "resume" }), /회장이 없습니다/);
		assert.match(await run(page, { kind: "grant_h", target: id("V"), reason: "compromised", evidence: ["video_call"] }), /완료/);
		assert.match(await run(page, { kind: "resume" }), /로그인 확인/, "waits for the new president's sign-in");
		await context.close();
	}
	{
		const { context, page } = await open(ADMIN, "V", 0);
		assert.match(await page.textContent("#ra-error"), /복구가 필요한 상태/, "still locked until resume");
		await page.click("#ra-signin-check");
		await page.waitForFunction(() => /기록했습니다/.test(document.getElementById("ra-signin-msg").textContent));
		await context.close();
	}
	{
		const { context, page } = await open(RECOVERY, "OP", 2);
		assert.match(await page.textContent("#rc-signin"), /있음/);
		assert.match(await run(page, { kind: "resume" }), /완료/);
		await page.waitForFunction(() => document.getElementById("rc-needs").textContent === "정상");
		await context.close();
	}
	{
		const { context, page } = await open(ADMIN, "V", 0);
		await page.waitForSelector("#ra-body:not([hidden])");
		await context.close();
	}
	ok("recovery: H to a checked member, their sign-in through the staff page, then resume reopens the pages");

	// ── E-mail recovery ────────────────────────────────────────────────────────────
	{
		const { context, page } = await open(RECOVERY, "OP", 2);
		assert.match(await run(page, { kind: "email", target: id("MM"), reason: "lost_email", evidence: ["in_person", "staff_confirm"], email: "mmnew@example.test" }), /30분 안에/);
		await context.close();
	}
	{
		// The same opening (the deploy variable live) covers the claim.
		const { context, page } = await open(ADMIN, "MMNEW", 2);
		await page.waitForSelector("#ra-claim:not([hidden])");
		await page.click("#ra-claim-send");
		await page.waitForFunction(() => /mmnew@example\.test/.test(document.getElementById("ra-claim-msg").textContent));
		await context.close();
	}
	{
		const { context, page } = await open(ADMIN, "NOBODY", 0);
		await page.waitForSelector("#ra-claim:not([hidden])");
		await page.click("#ra-claim-send");
		await page.waitForFunction(() => /열려 있지 않습니다/.test(document.getElementById("ra-claim-msg").textContent));
		await context.close();
	}
	{
		const { context, page } = await open(RECOVERY, "OP", 2);
		assert.match(await run(page, { kind: "email", target: id("MM"), reason: "lost_email", evidence: ["in_person"], email: "mmnew@example.test" }), /입력이 올바르지/, "one kind of evidence is not enough");
		assert.match(await run(page, { kind: "email", target: id("MM"), reason: "lost_email", evidence: ["in_person", "staff_confirm"], email: "mmnew@example.test" }), /완료/);
		await context.close();
	}
	assert.deepEqual(sql(`SELECT email FROM member_emails WHERE member_id = '${id("MM")}' AND removed_at IS NULL`).map((r) => r.email), ["mmnew@example.test"]);
	assert.deepEqual(sql(`SELECT role FROM role_grants WHERE member_id = '${id("MM")}' AND revoked_at IS NULL`).map((r) => r.role), ["MM"]);
	{
		const { context, page } = await open(ADMIN, "MMNEW", 0);
		await page.waitForSelector("#ra-body:not([hidden])");
		await context.close();
	}
	ok("e-mail recovery: the new address proves itself on the recruiting page (only while open), two kinds of evidence, the same member and roles");

	// ── Storage, network, console ──────────────────────────────────────────────────
	assert.equal(count("op_guards"), 0);
	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	assert.deepEqual([...new Set(failed)], [], `failed loads: ${failed.join(", ")}`);
	const errors = consoleLines.filter((l) => !/Failed to load resource: the server responded with a status of (4\d\d|503)|net::ERR_CONNECTION_RESET/.test(l));
	assert.deepEqual(errors, [], `console: ${errors.join(" | ")}`);
	ok("no request outside 127.0.0.1, no server error but the intended recovery_needed, no script error; op_guards empty");
} finally {
	await browser?.close();
	stopAll();
	await new Promise((r) => setTimeout(r, 1500));
	fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
}
console.log(`${results.length} checks passed (local D1 only; the local state was wiped). Screenshots: ${SHOTS}`);
