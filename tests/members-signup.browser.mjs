// A member's way in, end to end on this computer: /my/ (astro dev on 127.0.0.1:4321)
// through the local recruitment Worker (127.0.0.1:8798) against wrangler's local D1, in
// Chrome via Playwright, with the president approving on the 회원 tab in between. Google is
// a made-up account list in the local Worker; nothing is sent to Google.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-signup.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { checkLocalOnly, RECRUIT_TARGET } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", MY = `${BASE}/my/`;
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", MY]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;

async function phone(options = {}) {
	const context = await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR", reducedMotion: "reduce", ...options });
	await context.route("**/*", (route) => /^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(route.request().url()) ? route.continue() : (outside.push(route.request().url()), route.abort()));
	const page = await context.newPage();
	page.on("pageerror", (e) => errors.push(String(e)));
	await page.goto(MY);
	return page;
}
const state = (page, name) => page.locator(`[data-state="${name}"]`).waitFor();
/** One state on screen, at most one message, nothing sticking out sideways. */
async function tidy(page, errorsShown = 0) {
	assert.equal(await page.locator("[data-state]:visible").count(), 1);
	assert.equal(await page.locator("[data-error]:visible").count(), errorsShown);
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
async function signIn(page, account) {
	await page.locator('[data-state]:visible a[href^="/auth/login"]').first().click();
	await page.getByRole("link", { name: account, exact: true }).click();
	await page.waitForURL(/\/my\//);
}

try {
	for (let i = 0; i < 240 && !(await up(MY) && await up(`${BASE}/api/auth/join`)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: "chrome", headless: true });

	const page = await phone();
	await state(page, "signed_out");
	await tidy(page);
	await signIn(page, "취소");
	await page.getByText("로그인을 취소했어요.").waitFor();
	assert.equal(page.url(), MY, "the code leaves the address");
	await tidy(page, 1);
	await signIn(page, "new.member@example.test");
	await state(page, "name");
	assert.equal(await page.textContent("[data-email]"), "new.member@example.test");
	await tidy(page);
	ok("cancelled at Google, then signed in: the name form, with the account it is for");

	await page.fill("#my-name", "   ");
	await page.click("#my-form button");
	await page.getByText("이름을 적어 주세요. 50자까지").waitFor();
	// The answer is lost on the way; the same press again finds the request already in.
	await page.route("**/api/auth/join", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		await route.fetch();
		await route.abort();
	});
	await page.fill("#my-name", "오연출");
	await page.click("#my-form button");
	await page.getByText("지금은 안 돼요.").waitFor();
	await page.unroute("**/api/auth/join");
	await page.click("#my-form button");
	await state(page, "pending");
	await tidy(page);
	await page.reload();
	await state(page, "pending");
	ok("a blank name is refused; a name makes the request, and the page keeps saying it waits");

	const admin = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" })).newPage();
	await admin.goto(`${BASE}/admin/recruitment/`);
	await admin.click("#ra-tab-members");
	const request = admin.locator('[data-request="오연출"]');
	await request.waitFor();
	assert.match(await request.textContent(), /new\.member@example\.test/);
	await request.locator("summary").click();
	await request.getByText("이 요청만 승인").click();
	await admin.waitForFunction(() => document.getElementById("mt-msg").textContent.includes("오연출 님을 승인했습니다."));
	await signIn(page, "new.member@example.test");
	await state(page, "member");
	assert.equal(await page.textContent("[data-name]"), "오연출");
	await tidy(page);
	ok("the president approves it on the 회원 tab; the next sign-in opens");

	await admin.click("#mt-mem-title");
	const member = admin.locator('[data-member="오연출"]');
	await member.locator("summary").click();
	await member.getByRole("button", { name: /비활동으로/ }).click();
	const again = member.getByRole("button", { name: "한 번 더" });
	if (await again.count()) await again.click();
	await admin.waitForFunction(() => /비활동/.test(document.querySelector('[data-member="오연출"]')?.textContent ?? ""));
	await page.reload();
	await state(page, "season_pending");
	assert.match(await page.locator('[data-state="season_pending"] h2').innerText(), /^SP27\s+학기 확인 중이에요$/);
	await tidy(page);
	ok("not active this semester: 이번 학기 확인 중, signed in or not");

	await signIn(page, "m2@example.test");
	await state(page, "member");
	await page.locator("[data-out]:visible").click();
	await state(page, "signed_out");
	await page.waitForFunction(() => document.activeElement?.textContent.includes("회원 로그인"));
	assert.deepEqual((await page.context().cookies()).map((c) => c.name).filter((c) => /session|join/.test(c)), []);
	ok("signing out leaves nothing behind");

	const one = await phone();
	await signIn(one, "second.new@example.test");
	await state(one, "name");
	await one.fill("#my-name", "첫째");
	const two = await one.context().newPage();
	await two.goto(MY);
	await state(two, "name");
	await signIn(two, "second.new@example.test"); // a new ticket: the first tab's form is out of date
	await state(two, "name");
	await one.click("#my-form button");
	await one.getByText("이 브라우저에서 다시 로그인했어요.").waitFor();
	await state(one, "name");
	assert.equal(await one.inputValue("#my-name"), "", "the name typed before is cleared");
	// Signed out in one tab: the other shows nothing of it once it is looked at again.
	const look = (p, hidden) => p.evaluate((h) => { Object.defineProperty(document, "hidden", { value: h, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
	await one.fill("#my-name", "둘째");
	await look(one, true);
	assert.equal(await one.locator("#my-name").isVisible(), false);
	await look(one, false);
	await one.locator("#my-name").waitFor();
	assert.equal(await one.inputValue("#my-name"), "둘째", "the same form: what was typed stays");
	await look(two, true);
	await one.locator("[data-out]:visible").click();
	await state(one, "signed_out");
	assert.equal(await one.textContent("[data-email]"), "");
	await look(two, false);
	await state(two, "signed_out");
	assert.equal(await two.textContent("[data-email]"), "");
	// An answer that arrives while the tab is out of sight shows nothing until it is looked at.
	let release;
	const held = new Promise((r) => { release = r; });
	await two.route("**/api/auth/join", async (route) => { await held; await route.fulfill({ json: { ok: true, state: "member", season: "SP27", name: "이전 사람" } }); });
	await look(two, false);
	await look(two, true);
	release();
	await two.waitForFunction(() => document.querySelector("[data-name]").textContent === "이전 사람");
	assert.equal(await two.getByText("이전 사람").isVisible(), false);
	await two.unroute("**/api/auth/join");
	await look(two, false);
	await state(two, "signed_out");
	ok("a form drawn before another sign-in is refused and cleared; the name form can be left");

	for (const [ua, words] of [["KAKAOTALK 10.8.0", "브라우저로 열기"], ["Instagram 300.0", "브라우저에서 열기"]]) {
		const inApp = await phone({ userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 ${ua}` });
		await state(inApp, "in_app");
		await inApp.getByText(words).first().waitFor();
		assert.equal(await inApp.locator('a[href^="/auth/login"]:visible').count(), 0, "no sign-in button that can't work");
		await tidy(inApp);
		assert.equal(await inApp.locator("[data-out]:visible").count(), 0);
		await inApp.route("**/api/auth/join", (route) => route.fulfill({ json: { ok: true, state: "season_pending", season: "SP27" } }));
		await inApp.reload();
		await inApp.locator("[data-out]:visible").waitFor();
		await inApp.context().close();
	}
	ok("inside KakaoTalk and Instagram: open it in Safari or Chrome instead");

	const english = await phone({ locale: "en-US" });
	await english.getByRole("heading", { name: "Member sign-in" }).waitFor();
	await tidy(english);
	await english.route("**/api/auth/join", (route) => route.fulfill({ status: 404, json: { ok: false, code: "not_found" } }));
	await english.reload();
	await english.getByText("Not open yet").waitFor();
	await english.unroute("**/api/auth/join");
	await english.route("**/api/auth/join", (route) => route.abort());
	await english.reload();
	await english.getByText("Couldn't load this page").waitFor();
	ok("in English; switched off says not open yet; no connection says so");

	assert.deepEqual(errors, []);
	assert.deepEqual(outside, []);
	ok("no page error, nothing sent outside this computer");
} finally {
	await browser?.close();
	const ended = new Promise((r) => dev.once("exit", r));
	dev.kill("SIGTERM");
	await ended;
	await new Promise((r) => setTimeout(r, 1000));
	reset();
}
