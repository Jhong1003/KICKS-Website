// The staff page's 정산 end to end on this computer: astro dev on 127.0.0.1:4321 behind the
// local recruitment Worker (127.0.0.1:8798), wrangler's local D1 and the made-up staff of
// d1/recruit_dev.mjs. Google is the local Worker's made-up account list.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/staff-settle.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
// SHOTS=<folder> also saves phone and desktop screenshots there.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { checkLocalOnly, RECRUIT_TARGET, RECRUIT_ENV, RECRUIT_LOCAL_ARGS } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", STAFF = `${BASE}/staff/`, SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", STAFF]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const DESK = { viewport: { width: 1440, height: 900 } };

async function open(options = DESK) {
	const context = await browser.newContext({ locale: "ko-KR", reducedMotion: "reduce", ...options });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) return route.continue();
		outside.push(url);
		return route.abort();
	});
	const page = await context.newPage();
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("pageerror", (e) => errors.push(String(e)));
	page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
	await page.goto(STAFF);
	return page;
}
async function signedIn(account, options) {
	const page = await open(options);
	await page.locator("#st-in").waitFor({ state: "visible" });
	await page.locator("#st-in").click();
	await page.getByRole("link", { name: account, exact: true }).click();
	await page.waitForURL(/\/staff\/$/);
	return page;
}
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const toastSays = async (page, text) => page.locator("#st-toast.on", { hasText: text }).waitFor();
const WRANGLER = "node_modules/.bin/wrangler";
const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const settle = (page) => page.locator("#st-side:visible button, #st-mnav:visible button", { hasText: "정산" }).first();
const row = (page, title) => page.locator("li.settle", { has: page.locator(".m-title", { hasText: title }) });
const share = (page, title, i) => row(page, title).locator("li.settle-share").nth(i);

try {
	for (let i = 0; i < 120 && !(await up(STAFF)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome" });

	// A PR manager makes one: an even split with themself in it, two people picked.
	{
		const page = await signedIn("pr@example.test");
		await settle(page).click();
		await page.locator("#st-main h1", { hasText: "정산" }).waitFor();
		await page.locator(".quiet-empty", { hasText: "아직 정산이 없어요" }).waitFor();
		await page.getByRole("button", { name: "+ 새 정산" }).click();
		await page.locator(".settle-people li").first().waitFor();
		const names = await page.locator(".settle-people li label").allInnerTexts();
		assert.ok(names.length >= 2 && !names.some((n) => /pr@/.test(n)), "everyone but me");
		await page.getByRole("textbox", { name: "제목" }).fill("시험 회식");
		await page.getByRole("textbox", { name: "총액", exact: true }).fill("30.01");
		await page.locator(".settle-people li input[type=checkbox]").nth(0).check();
		await page.locator(".settle-people li input[type=checkbox]").nth(1).check();
		await page.locator(".settle-form .settle-sum", { hasText: "$10.00 × 2명 · 받을 돈 $20.00" }).waitFor();
		await page.getByRole("button", { name: "만들기" }).click();
		await toastSays(page, "정산을 만들었어요");
		await row(page, "시험 회식").locator(".m-side", { hasText: "$0.00 / $20.00" }).waitFor();
		ok("making one: an even split, my extra cent kept by me");

		// Paid, an amount changed, someone's 송금했어요 turned down.
		await share(page, "시험 회식", 0).getByRole("button", { name: "받았어요" }).click();
		await toastSays(page, "받음");
		await share(page, "시험 회식", 0).locator(".settle-st", { hasText: "✓ 받음" }).waitFor();
		await share(page, "시험 회식", 1).getByRole("button", { name: "금액" }).click();
		await page.getByLabel("새 금액").fill("12.5");
		await page.getByRole("button", { name: "바꾸기" }).click();
		await toastSays(page, "금액을 바꿨어요");
		await share(page, "시험 회식", 1).locator(".settle-c", { hasText: "$12.50" }).waitFor();
		await row(page, "시험 회식").locator(".m-side", { hasText: "$10.00 / $22.50" }).waitFor();
		const [{ share_id: sid, member_id: who }] = sql("SELECT share_id, member_id FROM settlement_shares WHERE state = 'open' ORDER BY share_id LIMIT 1");
		sql(`INSERT INTO settlement_reports (share_id, member_id, cents, client_id, reported_at, write_id) SELECT ${sid}, '${who}', cents, '${"a".repeat(32)}', '2027-01-12T18:00:00Z', 'browser-test' FROM settlement_shares WHERE share_id = ${sid}`);
		await page.reload();
		await settle(page).click();
		await settle(page).locator(".todo-dot").waitFor();
		await page.locator(".settle-wait", { hasText: "1건" }).waitFor();
		if (!(await row(page, "시험 회식").locator(".settle-body").isVisible())) await row(page, "시험 회식").locator(".m-row").click();
		await share(page, "시험 회식", 1).locator(".settle-report").waitFor();
		assert.equal(await share(page, "시험 회식", 1).getByRole("button", { name: "금액" }).count(), 0, "no amount change while a report waits");
		await share(page, "시험 회식", 1).getByRole("button", { name: "반려" }).click();
		await page.getByLabel("반려 이유").fill("아직 안 들어왔어요");
		await share(page, "시험 회식", 1).locator("form").getByRole("button", { name: "반려" }).click();
		await toastSays(page, "반려했어요");
		await share(page, "시험 회식", 1).locator(".hint", { hasText: "반려함: 아직 안 들어왔어요" }).waitFor();
		await shot(page, "settle-desk");
		ok("payment, amount, a 송금했어요 turned down with its reason");

		// An editor opened before someone else's change closes instead of sending what it read.
		await row(page, "시험 회식").getByRole("button", { name: "정보 고치기" }).click();
		await page.getByRole("textbox", { name: "보낼 곳" }).waitFor();
		sql("UPDATE settlements SET pay_note = 'Zelle (다른 화면)', rev = rev + 1");
		await page.getByRole("textbox", { name: "보낼 곳" }).fill("Venmo @old");
		await row(page, "시험 회식").getByRole("button", { name: "저장" }).click();
		await toastSays(page, "다른 곳에서 먼저 바뀌었어요");
		await row(page, "시험 회식").locator(".hint", { hasText: "보낼 곳: Zelle (다른 화면)" }).waitFor();
		assert.equal(await page.getByRole("textbox", { name: "보낼 곳" }).count(), 0, "the stale editor is closed");
		assert.equal(sql("SELECT pay_note FROM settlements")[0].pay_note, "Zelle (다른 화면)");
		ok("a stale editor closes after the conflict; nothing old is sent again");

		// Cancelled with two taps: what was paid stays.
		await row(page, "시험 회식").getByRole("button", { name: "정산 취소" }).click();
		await row(page, "시험 회식").getByRole("button", { name: /한 번 더 누르면 취소/ }).click();
		await toastSays(page, "정산을 취소했어요");
		await row(page, "시험 회식").locator(".m-by", { hasText: "취소됨" }).waitFor();
		const states = sql("SELECT state FROM settlement_shares ORDER BY share_id").map((r) => r.state);
		assert.deepEqual(states, ["paid", "cancelled"]);
		await page.context().close();
		ok("cancelling keeps the paid share, cancels the rest");
	}

	// Nobody else sees it, the president included; a phone fits.
	{
		for (const account of ["h@example.test", "v@example.test"]) {
			const page = await signedIn(account, PHONE);
			await settle(page).click();
			await page.locator(".quiet-empty", { hasText: "아직 정산이 없어요" }).waitFor();
			assert.equal(await page.locator("li.settle").count(), 0, account);
			await page.getByRole("button", { name: "+ 새 정산" }).click();
			await page.locator(".settle-people li").first().waitFor();
			assert.ok(await fits(page), `${account}: fits a phone`);
			await shot(page, `settle-phone-${account.split("@")[0]}`);
			await page.context().close();
		}
		ok("other staff, the president included, see none of it; the form fits a phone");
	}

	assert.deepEqual(errors, [], "no page errors");
	assert.deepEqual(outside, [], "nothing outside 127.0.0.1");
	ok("no errors, nothing outside");
} finally {
	if (errors.length) console.error("page errors:", errors);
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
