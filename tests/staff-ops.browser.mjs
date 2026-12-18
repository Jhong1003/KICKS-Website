// Staff operations end to end on this computer: the president's 운영진 tab on the
// recruiting admin page (astro dev on 127.0.0.1:4321) through the local recruitment
// Worker (wrangler dev on 127.0.0.1:8798) against wrangler's local D1, in Chrome via
// Playwright. Made-up people (<code>@example.test) only; sign-in is the local Worker's
// stand-in (cookie kicks-local-as).
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/staff-ops.browser.mjs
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
const ADMIN = `${BASE}/admin/recruitment/`;
const SHOTS = "/tmp/staff-ops-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const portFree = (port) => new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => s.close(() => r(true))); });
for (const p of [4321, 8798]) if (!(await portFree(p))) { console.error(`port ${p} is in use (stop the other server first)`); process.exit(1); }

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const count = (table, where = "1") => sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;

const PEOPLE = { H: ["H"], V: ["V"], CL: ["CL"], MEMBER: [] };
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
	try { if ((await fetch(ADMIN)).ok && (await fetch(`${BASE}/api/recruit/form?season=${SEASON}&form=new_player`)).ok) break; } catch { /* starting */ }
	await new Promise((r) => setTimeout(r, 500));
}

const outside = [], consoleLines = [], failed = [];
let browser;
const results = [];
const ok = (name) => { results.push(name); console.log(`ok - ${name}`); };

async function as(code, viewport = { width: 1280, height: 900 }) {
	const context = await browser.newContext({ viewport, locale: "ko-KR" });
	await context.addCookies([{ name: "kicks-local-as", value: code, url: BASE }]);
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (!/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) { outside.push(url); return route.abort(); }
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
	page.on("response", (r) => { if (r.status() >= 500) failed.push(`${r.status()} ${r.url()}`); });
	await page.goto(ADMIN);
	await page.waitForFunction(() => !document.getElementById("ra-body").hidden || !document.getElementById("ra-error").hidden);
	return { context, page };
}
const openTab = async (page) => {
	await page.waitForSelector("#ra-tab-staffops:not([hidden])");
	await page.click("#ra-tab-staffops");
	await page.waitForFunction(() => /쓸 수 있는 회장/.test(document.getElementById("so-presidents").textContent));
};
const card = (page, name) => page.locator(".ra-track", { hasText: name });

try {
	browser = await chromium.launch({ channel: "chrome", headless: true });

	// ── Who sees the tab ───────────────────────────────────────────────────────────
	for (const code of ["V", "CL", "MEMBER"]) {
		const { context, page } = await as(code);
		await page.waitForTimeout(600);
		assert.equal(await page.locator("#ra-tab-staffops").isHidden(), true, code);
		const r = await page.evaluate(async () => (await fetch("/api/members/admin/staff", { cache: "no-store" })).status);
		assert.equal(r, 403, code);
		await context.close();
	}
	ok("vice president, a manager and a plain member see no 운영진 tab, and the API refuses them (403)");

	// ── The address check before registering ───────────────────────────────────────
	{
		const { context, page } = await as("BP");
		const shown = await page.evaluate(async () => (await fetch("/api/recruit/admin/whoami", { cache: "no-store" })).json());
		assert.deepEqual(shown, { ok: true, email: "bp@example.test" });
		assert.equal(await page.locator("#ra-body").isHidden(), true, "not a member yet: the admin page stays closed");
		await context.close();
	}
	ok("the person to register sees their own sign-in address at the check address; the admin page stays closed for them");

	// ── Registering ────────────────────────────────────────────────────────────────
	{
		const { context, page } = await as("H");
		await openTab(page);
		assert.match(await page.textContent("#so-presidents"), new RegExp(`${SEASON} 쓸 수 있는 회장 1명`));
		await page.fill("#so-name", "Browser Person");
		await page.fill("#so-email", "bp@example.test");
		await page.check('#so-reg-roles input[value="CL"]');
		await page.fill("#so-reg-tasks", "contact club");
		await page.click("#so-register");
		await page.waitForFunction(() => /입력이 올바르지 않습니다/.test(document.getElementById("so-reg-msg").textContent));
		assert.equal(count("members", "display_name = 'Browser Person'"), 0, "no address check ticked: nothing saved");
		await page.check("#so-identity");
		// The first answer is lost after the server has done the work; the same button sends the same operation again.
		let dropped = false;
		await page.route("**/api/members/admin/op", async (route) => {
			if (dropped) return route.continue();
			dropped = true;
			await route.fetch();
			return route.abort("connectionreset");
		});
		await page.click("#so-register");
		await page.waitForFunction(() => /서버에 연결할 수 없습니다/.test(document.getElementById("so-reg-msg").textContent));
		assert.equal(count("members", "display_name = 'Browser Person'"), 1, "the server did it once");
		await page.click("#so-register");
		await page.waitForFunction(() => /이미 처리된 작업입니다/.test(document.getElementById("so-reg-msg").textContent));
		assert.equal(count("members", "display_name = 'Browser Person'"), 1, "the resend didn't run it again");
		assert.equal(count("staff_operations", "kind = 'register'"), 1);
		await card(page, "Browser Person").waitFor();
		await page.screenshot({ path: `${SHOTS}/staff-tab.png`, fullPage: true });
		await context.close();
	}
	{
		const { context, page } = await as("BP");
		await page.waitForFunction(() => /역할: Club 매니저/.test(document.getElementById("ra-me").textContent));
		assert.equal(await page.locator("#ra-tab-staffops").isHidden(), true);
		await context.close();
	}
	ok("president registers a staff member once (address check ticked); a lost answer resent with the same operation id isn't run twice; the new person sees exactly their role");

	// ── Last president, offboarding ────────────────────────────────────────────────
	{
		const { context, page } = await as("H");
		await openTab(page);
		const me = card(page, "Test H");
		await me.locator("button", { hasText: "회장 ✕" }).click();
		await me.locator(".ra-msg").filter({ hasText: "마지막 회장" }).waitFor();
		assert.equal(count("role_grants", `member_id = '${id("H")}' AND role = 'H' AND revoked_at IS NULL`), 1);
		const bp = card(page, "Browser Person");
		const off = bp.locator('button[data-act="offboard"]');
		await off.click();
		assert.equal(count("member_terms", "status = 'inactive'"), 0, "the first press only arms it");
		await off.click();
		await page.waitForFunction(() => /세션도 취소해 주세요/.test(document.getElementById("so-msg").textContent));
		const bpId = sql("SELECT member_id FROM members WHERE display_name = 'Browser Person'")[0].member_id;
		assert.equal(count("role_grants", `member_id = '${bpId}' AND revoked_at IS NULL`), 0);
		assert.equal(count("assignments", `member_id = '${bpId}' AND revoked_at IS NULL`), 0);
		assert.equal(count("member_terms", `member_id = '${bpId}' AND status = 'inactive'`), 1);
		await card(page, "Browser Person").locator("button", { hasText: "다시 활동" }).waitFor();
		await context.close();
	}
	{
		const { context, page } = await as("BP");
		await page.waitForFunction(() => !document.getElementById("ra-error").hidden);
		assert.equal(await page.locator("#ra-body").isHidden(), true);
		await context.close();
	}
	ok("the last president can't take their own H away; offboarding (two presses) takes every right, reminds to revoke Access sessions, and the person is shut out");

	// ── Round-1 fixes: semester switch, unreadable answer, next-semester-only person ──
	{
		const { context, page } = await as("H");
		await openTab(page);
		// A slow semester switch: nothing can be sent for either semester until it has loaded.
		await page.route("**/api/members/admin/staff", async (route) => { await new Promise((r) => setTimeout(r, 1500)); return route.fallback(); });
		const opsBefore = count("staff_operations");
		await page.selectOption("#so-season", { index: 1 });
		assert.equal(await page.locator("#so-register").isDisabled(), true, "register is off while the other semester loads");
		assert.equal(await page.locator(".ra-track").count(), 0, "the old semester's buttons are gone at once");
		await page.waitForFunction(() => !document.getElementById("so-register").disabled);
		assert.equal(count("staff_operations"), opsBefore);
		// Register someone for next semester only; the server's answer comes back unreadable.
		await page.fill("#so-name", "Next Only");
		await page.fill("#so-email", "nextonly@example.test");
		await page.check('#so-reg-roles input[value="MM"]');
		await page.check("#so-identity");
		let garbled = false;
		await page.route("**/api/members/admin/op", async (route) => {
			if (garbled) return route.continue();
			garbled = true;
			await route.fetch();
			// fulfil below instead of the real answer
			return route.fulfill({ status: 200, contentType: "application/json", body: "{\"ok\": tr" });
		});
		await page.click("#so-register");
		await page.waitForFunction(() => /서버에 연결할 수 없습니다/.test(document.getElementById("so-reg-msg").textContent));
		await page.click("#so-register");
		await page.waitForFunction(() => /이미 처리된 작업입니다/.test(document.getElementById("so-reg-msg").textContent));
		assert.equal(count("members", "display_name = 'Next Only'"), 1, "an unreadable answer kept the operation id: no second member");
		const next = sql("SELECT season FROM member_terms t JOIN members m ON m.member_id = t.member_id WHERE m.display_name = 'Next Only'");
		assert.equal(next.length, 1);
		assert.notEqual(next[0].season, SEASON, "registered for the next semester only");
		// Offboarding a next-semester-only person is offered.
		const card2 = card(page, "Next Only");
		await card2.locator('button[data-act="offboard"]').click();
		await card2.locator('button[data-act="offboard"]').click();
		await page.waitForFunction(() => /세션도 취소해 주세요/.test(document.getElementById("so-msg").textContent));
		assert.equal(count("role_grants", "revoked_at IS NULL AND member_id = (SELECT member_id FROM members WHERE display_name = 'Next Only')"), 0);
		await context.close();
	}
	ok("a semester switch disables sending until it has loaded; an unreadable answer keeps the operation id; a next-semester-only person can be offboarded");

	// ── Round-2 fix: switching semester while an offboard is on its way ─────────────
	{
		const { context, page } = await as("H");
		await openTab(page);
		await page.route("**/api/members/admin/op", async (route) => { await new Promise((r) => setTimeout(r, 1500)); return route.fallback(); });
		const btn = card(page, "Test V").locator('button[data-act="offboard"]');
		await btn.click();
		await btn.click();
		await page.selectOption("#so-season", { index: 1 });
		await page.waitForFunction(() => /세션도 취소해 주세요/.test(document.getElementById("so-msg").textContent));
		assert.equal(count("member_terms", `member_id = '${id("V")}' AND status = 'inactive'`), 1);
		await context.close();
	}
	ok("an offboard still answered (with the Access reminder) when the semester is switched while it is on its way");

	// ── Staff app sign-in missing or expired ───────────────────────────────────────
	// Cloudflare Access answers a request without that app's sign-in with a redirect to its
	// login page; the page must say so and keep the tab, never hide it or report "server down".
	{
		const { context, page } = await as("H");
		const toLogin = (route) => route.fulfill({ status: 302, headers: { Location: "https://team.example.test/cdn-cgi/access/login" } });
		await page.route("**/api/members/admin/**", toLogin);
		await page.reload();
		await page.waitForSelector("#ra-tab-staffops:not([hidden])");
		await page.click("#ra-tab-staffops");
		await page.waitForSelector("#so-login:not([hidden])");
		assert.match(await page.textContent("#so-login"), /로그인하지 않았거나 로그인이 만료되었습니다/);
		assert.equal(await page.getAttribute("#so-login a", "href"), "/api/members/admin/login");
		await page.screenshot({ path: `${SHOTS}/staff-login-needed.png`, fullPage: true });
		// Still missing: "다시 확인" keeps the notice.
		await page.click("#so-login-retry");
		await page.waitForTimeout(400);
		assert.equal(await page.locator("#so-login").isHidden(), false);
		// Signed in (in another tab): "다시 확인" loads the tab.
		await page.unroute("**/api/members/admin/**", toLogin);
		await page.click("#so-login-retry");
		await page.waitForFunction(() => /쓸 수 있는 회장/.test(document.getElementById("so-presidents").textContent));
		assert.equal(await page.locator("#so-login").isHidden(), true);
		// History refused at sign-in: said so, never an empty list passed off as "no operations".
		await page.route("**/api/members/admin/operations", toLogin);
		await page.click("#ra-tab-staffops");
		await page.waitForSelector("#so-login:not([hidden])");
		assert.match(await page.textContent("#so-ops"), /최근 작업을 불러오지 못했습니다/);
		await page.unroute("**/api/members/admin/operations", toLogin);
		await page.click("#ra-tab-staffops");
		await page.waitForFunction(() => document.getElementById("so-login").hidden && !/불러오지 못했습니다/.test(document.getElementById("so-ops").textContent));
		// An operation whose answer is lost after the server did it, then refused at sign-in,
		// then sent again after signing in: one operation id throughout, run once, and what
		// was entered on the card survives "다시 확인".
		const before = count("staff_operations");
		const sent = [];
		let step = 0;
		await page.route("**/api/members/admin/op", async (route) => {
			sent.push(JSON.parse(route.request().postData()));
			step += 1;
			if (step === 1) { await route.fetch(); return route.abort("connectionreset"); }
			if (step === 2) return toLogin(route);
			return route.continue();
		});
		const me = card(page, "Test H");
		await me.locator("details summary").click();
		await me.locator('input[value="MD"]').check();
		await me.locator('textarea[aria-label="추가할 업무"]').fill("intake player");
		await me.locator("details select").selectOption("correction");
		await me.locator("button", { hasText: "추가" }).click();
		await page.waitForFunction((m) => /서버에 연결할 수 없습니다/.test(document.getElementById(m).textContent), `so-msg-${id("H")}`);
		assert.equal(count("staff_operations"), before + 1, "the server did it once");
		await me.locator("button", { hasText: "추가" }).click();
		await page.waitForSelector("#so-login:not([hidden])");
		assert.match(await page.textContent(`#so-msg-${id("H")}`), /운영진 로그인이 필요합니다/);
		await page.click("#so-login-retry");
		await page.waitForFunction(() => /운영진 로그인을 확인했습니다/.test(document.getElementById("so-msg").textContent));
		assert.equal(await me.locator('input[value="MD"]').isChecked(), true, "roles kept");
		assert.equal(await me.locator('textarea[aria-label="추가할 업무"]').inputValue(), "intake player", "tasks kept");
		assert.equal(await me.locator("details select").inputValue(), "correction", "reason kept");
		await me.locator("button", { hasText: "추가" }).click();
		// Answered "done before": the card is redrawn with the role on it.
		await page.waitForFunction(() => [...document.querySelectorAll(".ra-track .ra-small-btn")].some((b) => b.textContent === "경기운영팀장 ✕"));
		assert.equal(sent.length, 3);
		assert.ok(sent.every((b) => b.opId === sent[0].opId), "one operation id for all three sends");
		assert.ok(sent.every((b) => JSON.stringify({ ...b, opId: 0 }) === JSON.stringify({ ...sent[0], opId: 0 })), "the same content each time");
		assert.equal(count("staff_operations"), before + 1, "run once");
		assert.equal(count("role_grants", `member_id = '${id("H")}' AND role = 'MD' AND revoked_at IS NULL`), 1);
		await page.unroute("**/api/members/admin/op");
		await context.close();
	}
	ok("staff-app sign-in missing or expired: the tab stays with a login notice and link, '다시 확인' loads it once signed in; a refused history load says so; an operation lost, then refused at sign-in, keeps its id and the card's input and runs once");

	// ── Recruiting app sign-in expired while saving ────────────────────────────────
	{
		const { context, page } = await as("H");
		await page.waitForSelector("#ra-status-save:not([hidden])");
		const before = sql(`SELECT rev FROM recruitment_settings WHERE season = '${SEASON}'`)[0].rev;
		await page.route("**/api/recruit/admin/status", (route) => route.request().method() === "POST"
			? route.fulfill({ status: 302, headers: { Location: "https://team.example.test/cdn-cgi/access/login" } }) : route.continue());
		await page.selectOption("#ra-w-player", "closed");
		await page.click("#ra-status-save");
		await page.waitForFunction(() => /로그인이 만료되었습니다/.test(document.getElementById("ra-status-msg").textContent));
		assert.equal(await page.inputValue("#ra-w-player"), "closed", "the choice stays on screen");
		assert.equal(sql(`SELECT rev FROM recruitment_settings WHERE season = '${SEASON}'`)[0].rev, before, "nothing saved");
		await context.close();
	}
	ok("recruiting app sign-in expired while saving: '로그인이 만료되었습니다' with the choice kept, nothing saved (not reported as server down)");

	// ── Phone width ────────────────────────────────────────────────────────────────
	{
		const { context, page } = await as("H", { width: 390, height: 844 });
		await openTab(page);
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert.ok(overflow <= 1, `no sideways scroll (${overflow}px)`);
		await page.screenshot({ path: `${SHOTS}/staff-tab-phone.png`, fullPage: true });
		await context.close();
	}
	ok("the tab fits a phone screen");

	// ── Storage, network, console ──────────────────────────────────────────────────
	assert.equal(count("op_guards"), 0);
	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	assert.deepEqual([...new Set(failed)], [], `failed loads: ${failed.join(", ")}`);
	const errors = consoleLines.filter((l) => !/Failed to load resource: the server responded with a status of 4\d\d|net::ERR_CONNECTION_RESET/.test(l));
	assert.deepEqual(errors, [], `console: ${errors.join(" | ")}`);
	ok("no request outside 127.0.0.1, no server error, no script error in the console; op_guards empty");
} finally {
	await browser?.close();
	stopAll();
	await new Promise((r) => setTimeout(r, 1500));
	fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
}
console.log(`${results.length} checks passed (local D1 only; the local state was wiped). Screenshots: ${SHOTS}`);
