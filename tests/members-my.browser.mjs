// My KICKS (/my/) for a signed-in member, end to end on this computer: astro dev on
// 127.0.0.1:4321 behind the local recruitment Worker (127.0.0.1:8798), wrangler's local D1,
// and the made-up league of d1/local_members.mjs (localMyData: week 3 a few days ahead, so
// its answers are open). Google is the local Worker's made-up account list.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-my.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
// SHOTS=<folder> also saves phone and desktop screenshots there.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { checkLocalOnly, RECRUIT_TARGET } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", MY = `${BASE}/my/`, SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", MY]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;

async function open(options = {}) {
	const context = await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR", reducedMotion: "reduce", ...options });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) return route.continue();
		// /benefits/ is a public page with the site's analytics, as before; /my/ has none. Blocked here either way.
		const from = route.request().frame()?.url() ?? "";
		if (!(/googletagmanager\.com/.test(url) && /\/benefits\//.test(from))) outside.push(url);
		return route.abort();
	});
	const page = await context.newPage();
	// astro dev's own toolbar sits over the bottom of the page; the built site has none.
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("pageerror", (e) => errors.push(String(e)));
	page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
	await page.goto(MY);
	return page;
}
/** Signed in with a made-up account; the member's screens drawn. */
async function signedIn(account, options) {
	const page = await open(options);
	await page.locator('[data-state="signed_out"]').waitFor();
	await page.locator('[data-state]:visible a[href^="/auth/login"]').first().click();
	await page.getByRole("link", { name: account, exact: true }).click();
	await page.waitForURL(/\/my\//);
	await page.locator('[data-state="member"]').waitFor();
	await page.locator('[data-pane="home"] > *').first().waitFor();
	return page;
}
const pane = (page, name) => page.locator(`[data-pane="${name}"]`);
const tab = async (page, name) => {
	await page.locator(`[data-tab="${name}"]`).click();
	await pane(page, name).locator("> *").first().waitFor();
	assert.equal(await page.locator(".my-pane:visible").count(), 1, `${name}: one pane`);
	assert.equal(await page.locator(`[data-tab="${name}"]`).getAttribute("aria-current"), "page");
};
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
/** Whether this name is listed as coming on 경기 날, going through each team's chip. */
async function listed(page, name) {
	const chips = pane(page, "match").locator(".my-chips button");
	for (let i = 0; i < await chips.count(); i++) {
		await chips.nth(i).click();
		await pane(page, "match").locator(`.my-chips button[aria-pressed="true"]`).nth(0).waitFor();
		if ((await pane(page, "match").locator("p:has(b.my-yes)").innerText()).includes(name)) return true;
	}
	return false;
}

try {
	for (let i = 0; i < 240 && !(await up(MY) && await up(`${BASE}/api/auth/join`)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: "chrome", headless: true });

	// 신모형 (m2): a member linked to a player on a team of the made-up league.
	const page = await signedIn("m2@example.test");
	assert.equal(await page.textContent("[data-name]"), "신모형");
	const home = await pane(page, "home").innerText();
	assert.match(home, /안녕하세요,\s*신모형님/);
	assert.match(home, /3주차 참석 여부 알려 주기/, "the answer still to give is on the home screen");
	assert.match(home, /\(목\) 밤 11시 59분까지/, "the closing day and time, plainly");
	assert.match(home, /멤버 혜택/);
	assert.ok(await fits(page));
	await shot(page, "1-home-phone");
	ok("home: hello, the next match, what to do, the benefits");

	// The to-do opens 경기 날; answering 참석 shows at once and after a reload.
	await page.locator(".my-todo").first().click();
	await pane(page, "match").locator(".my-rsvp").waitFor();
	const match = await pane(page, "match").innerText();
	assert.match(match, /3주차/);
	assert.match(match, /예시 체육관/);
	assert.match(match, /이번 주 경기에 오시나요/);
	assert.equal(await page.locator('.my-rsvp button[aria-pressed="true"]').count(), 0);
	await page.locator(".my-rsvp button.is-yes").click();
	await page.locator('.my-rsvp button.is-yes[aria-pressed="true"]').waitFor();
	assert.match(await pane(page, "match").innerText(), /참석/);
	assert.ok(await listed(page, "신모형"), "their own name in their team's list");
	await page.reload();
	await page.locator('[data-state="member"]').waitFor();
	await tab(page, "match");
	await page.locator('.my-rsvp button.is-yes[aria-pressed="true"]').waitFor();
	await shot(page, "2-match-phone");
	// Changing the answer.
	await page.locator(".my-rsvp button.is-no").click();
	await page.locator('.my-rsvp button.is-no[aria-pressed="true"]').waitFor();
	assert.equal(await page.locator('.my-rsvp button.is-yes[aria-pressed="true"]').count(), 0);
	await page.locator(".my-rsvp button.is-yes").click();
	await page.locator('.my-rsvp button.is-yes[aria-pressed="true"]').waitFor();
	assert.ok(await fits(page));
	ok("경기 날: answer 참석, kept after a reload, can be changed");

	// 내 시즌: the member's own numbers and weeks of the made-up league.
	await tab(page, "season");
	const season = await pane(page, "season").innerText();
	assert.match(season, /SP27/);
	assert.match(season, /1주차/);
	assert.match(season, /2주차/);
	assert.match(season, /골/);
	assert.ok(await fits(page));
	await shot(page, "3-season-phone");
	// The address keeps the tab: #season opens on it.
	await page.goto(`${MY}#season`);
	await page.locator('[data-state="member"]').waitFor();
	await pane(page, "season").locator("> *").first().waitFor();
	assert.equal(await page.locator('[data-tab="season"]').getAttribute("aria-current"), "page");
	ok("내 시즌: own goals, assists and weeks; #season opens it");

	// 혜택: the benefits page fills the card from the session: no name list, no member code.
	await tab(page, "home");
	await page.locator(".my-perks-link").click();
	await page.waitForURL(/\/benefits\//);
	await page.locator("#perks-hello-name").filter({ hasText: "신모형" }).waitFor();
	assert.equal(await page.locator("#perks-member").isVisible(), false, "no name list");
	assert.equal(await page.locator("#perks-switch").isVisible(), false);
	const coupons = page.locator("button.perk-use:visible:not([disabled])");
	if (await coupons.count()) {
		await coupons.first().click();
		await page.locator("#perk-confirm-ok").click();
		await page.locator("#perk-coupon-member").filter({ hasText: "신모형" }).waitFor();
		await page.locator("#perk-coupon-close").click();
		ok("혜택: the card is the member's own; a coupon opens under their name");
	} else ok("혜택: the card is the member's own (no partner offer open today to try a coupon)");
	await shot(page, "4-benefits-phone");
	assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => /perks|my|rsvp/.test(k))), [], "nothing about the member kept in the browser");

	// Account changed in another tab while a coupon is open: the old card and coupon go.
	{
		const first = await signedIn("m2@example.test");
		await first.goto(`${BASE}/benefits/`);
		await first.locator("#perks-hello-name").filter({ hasText: "신모형" }).waitFor();
		const use = first.locator("button.perk-use:visible:not([disabled])");
		if (await use.count()) {
			await use.first().click();
			await first.locator("#perk-confirm-ok").click();
			await first.locator("#perk-coupon-member").filter({ hasText: "신모형" }).waitFor();
			const second = await first.context().newPage();
			await second.goto(MY);
			await second.locator('[data-state="member"]').waitFor();
			await second.locator(".my-out[data-out]").click();
			await second.locator('[data-state="signed_out"]').waitFor();
			await second.locator('[data-state]:visible a[href^="/auth/login"]').first().click();
			await second.getByRole("link", { name: "m3@example.test", exact: true }).click();
			await second.locator('[data-state="member"]').waitFor();
			await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
			await first.locator("#perks-hello-name").filter({ hasText: "권임시" }).waitFor();
			assert.equal(await first.locator("#perks-coupon").isVisible(), false, "the coupon opened as the last member is closed");
			await use.first().click();
			await first.locator("#perk-confirm-ok").click();
			await first.locator("#perk-coupon-member").filter({ hasText: "권임시" }).waitFor();
			ok("signed in as someone else in another tab: the card and an open coupon follow");
		} else ok("signed in as someone else in another tab (no partner offer open today to try)");
		await first.context().close();
	}

	// A coupon opened with the member code, then a member's sign-in in another tab: it closes.
	{
		const shared = await signedIn("m2@example.test");
		await shared.goto(`${BASE}/benefits/`);
		const { members } = await shared.evaluate(() => JSON.parse(document.getElementById("perks-data").textContent));
		await shared.evaluate((id) => localStorage.setItem("kicks-perks-member", JSON.stringify({ player_id: id, code: "made-up-code" })), members[0].player_id);
		await shared.route("**/api/my/perks", (route) => route.fulfill({ status: 401, json: { ok: false } }));
		await shared.route("**/api/perks/redeem", (route) => route.fulfill({ json: { ok: true, redeemed_at: new Date().toISOString() } }));
		const asked = shared.waitForResponse("**/api/my/perks");
		await shared.goto(`${BASE}/benefits/`);
		await asked;
		const use = shared.locator("button.perk-use:visible:not([disabled])");
		if (await use.count()) {
			await use.first().click();
			await shared.locator("#perk-confirm-ok").click();
			await shared.locator("#perks-coupon").waitFor();
			await shared.unroute("**/api/my/perks");
			await shared.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
			await shared.locator("#perks-hello-name").filter({ hasText: "신모형" }).waitFor();
			assert.equal(await shared.locator("#perks-coupon").isVisible(), false, "the member-code coupon is closed");
			ok("a coupon opened with the member code closes once a member is signed in");
		} else ok("member code, then a member's sign-in (no partner offer open today to try)");
		await shared.context().close();
	}

	// A saved member-code card and a slow session answer: the coupon waits for the session.
	{
		const slow = await signedIn("m2@example.test");
		await slow.goto(`${BASE}/benefits/`);
		const { members } = await slow.evaluate(() => JSON.parse(document.getElementById("perks-data").textContent));
		await slow.evaluate((id) => localStorage.setItem("kicks-perks-member", JSON.stringify({ player_id: id, code: "made-up-code" })), members[0].player_id);
		const shared = [];
		await slow.route("**/api/perks/redeem", (route) => { shared.push(route.request().url()); return route.fulfill({ status: 500, json: { ok: false } }); });
		let release;
		const held = new Promise((r) => { release = r; });
		await slow.route("**/api/my/perks", async (route) => { await held; await route.continue(); });
		await slow.goto(`${BASE}/benefits/`);
		const use = slow.locator("button.perk-use:visible:not([disabled])");
		await slow.locator("#perks-home").waitFor();
		if (await use.count()) {
			await use.first().click();
			await slow.locator("#perk-confirm-ok").click();
			await slow.waitForTimeout(300);
			release();
			await slow.locator("#perk-coupon-member").filter({ hasText: "신모형" }).waitFor();
			assert.deepEqual(shared, [], "never logged under the saved name while the session was on its way");
			ok("a coupon pressed before the session answered goes under the signed-in member");
		} else { release(); ok("a slow session answer (no partner offer open today to try)"); }
		await slow.context().close();
	}

	// Switched off (the live site today): /api/my/perks is 404 and the page is the member-code page it was.
	for (const saved of [false, true]) {
		const plain = await open();
		await plain.route("**/api/my/perks", (route) => route.fulfill({ status: 404, json: { ok: false, code: "not_found" } }));
		if (saved) {
			await plain.goto(`${BASE}/benefits/`);
			const { members } = await plain.evaluate(() => JSON.parse(document.getElementById("perks-data").textContent));
			await plain.evaluate((id) => localStorage.setItem("kicks-perks-member", JSON.stringify({ player_id: id, code: "made-up-code" })), members[0].player_id);
		}
		const asked = plain.waitForResponse("**/api/my/perks");
		await plain.goto(`${BASE}/benefits/`);
		await asked;
		await plain.waitForTimeout(200);
		if (saved) {
			assert.equal(await plain.locator("#perks-home").isVisible(), true, "saved: the card of the name picked before");
			assert.equal(await plain.locator("#perks-switch").isVisible(), true, "and the usual 'not you?' switch");
		} else {
			assert.equal(await plain.locator("#perks-unlock").isVisible(), true, "the name list and member code");
			assert.equal(await plain.locator("#perks-member").isVisible(), true);
		}
		assert.equal(await plain.locator("#perks-my").isVisible(), false, "no My KICKS link");
		await plain.context().close();
	}
	ok("switched off: /benefits/ is the member-code page as before, with or without a saved name");

	// Another member on another team sees the answer in that team's list.
	const other = await signedIn("m3@example.test");
	assert.equal(await other.textContent("[data-name]"), "권임시");
	await tab(other, "match");
	assert.ok(await listed(other, "신모형"), "others see who said they're coming");
	assert.equal(await other.locator('.my-rsvp button[aria-pressed="true"]').count(), 0, "their own answer is still open");
	ok("another member sees who is coming, and has their own answer to give");

	// A member not linked to a player: no answer buttons, the reason in a line.
	const unlinked = await signedIn("m4@example.test");
	assert.equal(await unlinked.textContent("[data-name]"), "민신입");
	await tab(unlinked, "match");
	assert.match(await pane(unlinked, "match").innerText(), /회장이 선수 연결을 마치면 참석 응답을 할 수 있어요/);
	assert.equal(await unlinked.locator(".my-rsvp button:not([disabled])").count(), 0);
	await tab(unlinked, "season");
	assert.match(await pane(unlinked, "season").innerText(), /리그 기록 없음|기록이 없어요|아직/);
	ok("not linked to a player: no answer, no record, said plainly");

	// Desktop and English.
	const wide = await signedIn("m2@example.test", { viewport: { width: 1280, height: 900 }, locale: "en-US" });
	await wide.evaluate(() => window.kicksSetLang?.("en"));
	assert.match(await pane(wide, "home").innerText(), /Hi,/);
	assert.ok(await fits(wide));
	await shot(wide, "5-home-desktop");
	await tab(wide, "match");
	assert.match(await pane(wide, "match").innerText(), /Coming/);
	ok("desktop width and English");

	// Signing out.
	await page.goto(MY);
	await page.locator('[data-state="member"]').waitFor();
	await page.locator(".my-out[data-out]").click();
	await page.locator('[data-state="signed_out"]').waitFor();
	assert.equal(await page.locator('[data-state="member"]').isVisible(), false);
	const res = await page.evaluate(() => fetch("/api/my/match").then((r) => r.status));
	assert.equal(res, 401);
	ok("sign out: back to the sign-in screen; the API refuses");

	assert.deepEqual(errors, [], "no page error");
	assert.deepEqual(outside, [], "nothing sent outside this computer");
	ok("no page error, nothing sent outside this computer");
} finally {
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
