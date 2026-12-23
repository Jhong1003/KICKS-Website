// My KICKS 정산 (/my/#pay) end to end on this computer: astro dev on 127.0.0.1:4321 behind the
// local recruitment Worker (127.0.0.1:8798), wrangler's local D1 and the made-up people of
// d1/local_members.mjs. The local Worker has no finance database, so the club part says it
// can't be read; a staff settlement is put in with SQL and answered here.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/my-settle.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
// SHOTS=<folder> also saves phone screenshots there.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { checkLocalOnly, RECRUIT_TARGET, RECRUIT_ENV, RECRUIT_LOCAL_ARGS } from "../d1/local_guard.mjs";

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
const WRANGLER = "node_modules/.bin/wrangler";
const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const memberOf = (email) => sql(`SELECT member_id FROM member_emails WHERE email = '${email}' AND removed_at IS NULL`)[0].member_id;
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");
const item = (page, title) => pane(page, "pay").locator(".my-pay", { has: page.locator(".my-pay-top b", { hasText: title }) });

try {
	for (let i = 0; i < 240 && !(await up(MY) && await up(`${BASE}/api/auth/join`)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: "chrome", headless: true });

	// The president paid for a meal: 신모형 (m2) owes $12.50, someone else $12.51.
	const H = memberOf("h@example.test"), m2 = memberOf("m2@example.test"), m3 = memberOf("m3@example.test");
	sql(`INSERT INTO settlements (client_id, add_key, title, spent_on, pay_note, created_by, created_at, write_id)
		VALUES ('${hex(16)}', '${hex(32)}', '시험 고기집', '2026-12-01', 'Venmo @made-up', '${H}', '2026-12-01T20:00:00Z', 'browser-test')`);
	sql(`INSERT INTO settlement_shares (settle_id, member_id, sort_order, cents, write_id)
		SELECT settle_id, '${m2}', 0, 1250, 'browser-test' FROM settlements; INSERT INTO settlement_shares (settle_id, member_id, sort_order, cents, write_id)
		SELECT settle_id, '${m3}', 1, 1251, 'browser-test' FROM settlements`);

	const page = await signedIn("m2@example.test");
	await pane(page, "home").locator(".my-todo", { hasText: "낼 돈 1건" }).click();
	await pane(page, "pay").locator(".my-pay").first().waitFor();
	assert.equal(await page.locator('[data-tab="pay"]').getAttribute("aria-current"), "page");
	const text = await pane(page, "pay").innerText();
	assert.match(text, /시험 고기집/);
	assert.match(text, /\$12\.50/);
	assert.match(text, /보낼 사람 Test H/);
	assert.match(text, /Venmo @made-up/);
	assert.match(text, /동아리 장부를 지금 불러올 수 없어요/, "no finance database on this computer: said so, the rest still shows");
	assert.doesNotMatch(text, /12\.51/, "nobody else's share");
	ok("the home to-do leads to 정산; my share, to whom and where; nobody else's");

	// 송금했어요: two taps, then waiting; taken back; said again.
	await item(page, "시험 고기집").getByRole("button", { name: "송금했어요" }).click();
	await item(page, "시험 고기집").getByRole("button", { name: /\$12\.50 보냈으면 한 번 더/ }).click();
	await item(page, "시험 고기집").locator(".my-pill", { hasText: "확인 기다리는 중" }).waitFor();
	assert.deepEqual(sql("SELECT state FROM settlement_reports").map((r) => r.state), ["open"]);
	await shot(page, "my-pay-waiting");
	await item(page, "시험 고기집").getByRole("button", { name: "취소" }).click();
	await item(page, "시험 고기집").getByRole("button", { name: "송금했어요" }).waitFor();
	assert.deepEqual(sql("SELECT state FROM settlement_reports").map((r) => r.state), ["withdrawn"]);
	await item(page, "시험 고기집").getByRole("button", { name: "송금했어요" }).click();
	await item(page, "시험 고기집").getByRole("button", { name: /보냈으면 한 번 더/ }).click();
	await item(page, "시험 고기집").locator(".my-pill", { hasText: "확인 기다리는 중" }).waitFor();
	assert.equal(await pane(page, "home").locator(".my-todo", { hasText: "낼 돈" }).count(), 0, "nothing left to do once said");
	ok("송금했어요 with two taps; taken back; said again");

	// A slow answer: every 정산 button waits meanwhile. Then the refresh after it fails: no old buttons, "please refresh".
	sql(`INSERT INTO settlements (client_id, add_key, title, spent_on, created_by, created_at, write_id)
		VALUES ('${hex(16)}', '${hex(32)}', '시험 점심', '2026-12-02', '${H}', '2026-12-02T20:00:00Z', 'browser-test')`);
	sql(`INSERT INTO settlement_shares (settle_id, member_id, sort_order, cents, write_id) SELECT settle_id, '${m2}', 0, 800, 'browser-test' FROM settlements WHERE title = '시험 점심'`);
	await page.reload();
	await page.locator('[data-state="member"]').waitFor();
	await tab(page, "pay");
	let release, failRead = true;
	const held = new Promise((r) => (release = r));
	await page.route("**/api/my/settle/report", async (route) => { await held; await route.continue(); });
	await page.route((url) => url.pathname === "/api/my/settle", (route) => (failRead ? route.abort() : route.continue()));
	await item(page, "시험 점심").getByRole("button", { name: "송금했어요" }).click();
	await item(page, "시험 점심").getByRole("button", { name: /\$8\.00 보냈으면 한 번 더/ }).click();
	await item(page, "시험 점심").locator("button.my-pay-btn[disabled]", { hasText: "송금했어요" }).waitFor(); // on its way: the button waits
	assert.ok(await item(page, "시험 고기집").getByRole("button", { name: "취소" }).isDisabled(), "the other line's button waits too");
	release();
	await pane(page, "pay").getByText("정산을 불러오지 못했어요").waitFor();
	assert.equal(await pane(page, "pay").locator(".my-pay-btn, .my-pay-undo").count(), 0, "no stale buttons");
	assert.equal(sql("SELECT count(*) AS n FROM settlement_reports WHERE state = 'open'")[0].n, 2, "the report itself went in");
	failRead = false;
	await page.unroute("**/api/my/settle/report");
	await page.reload();
	await page.locator('[data-state="member"]').waitFor();
	await item(page, "시험 점심").locator(".my-pill", { hasText: "확인 기다리는 중" }).waitFor();
	ok("a slow answer: the buttons wait; a failed refresh shows no stale buttons");

	// The registrant turns it down: the reason shows, and the button is back.
	sql("UPDATE settlement_reports SET state = 'rejected', closed_at = '2026-12-02T00:00:00Z', closed_by = 'x', reason = '아직 안 들어왔어요' WHERE state = 'open'");
	await page.reload();
	await page.locator('[data-state="member"]').waitFor();
	await pane(page, "pay").locator(".my-pay").first().waitFor();
	await item(page, "시험 고기집").locator(".my-pay-no", { hasText: "아직 안 들어왔어요" }).waitFor();
	await item(page, "시험 고기집").getByRole("button", { name: "송금했어요" }).waitFor();
	// Paid meanwhile: the screen still showed the button; the second tap is refused and the screen catches up.
	sql(`UPDATE settlement_shares SET state = 'paid', paid_at = '2026-12-03T00:00:00Z', paid_by = '${H}', rev = rev + 1 WHERE member_id = '${m2}'`);
	await item(page, "시험 고기집").getByRole("button", { name: "송금했어요" }).click();
	await item(page, "시험 고기집").getByRole("button", { name: /보냈으면 한 번 더/ }).click();
	await page.locator("[data-app-error]", { hasText: "그사이 바뀌었어요" }).waitFor();
	await item(page, "시험 고기집").locator(".my-pill", { hasText: "납부 완료 · 12/3" }).waitFor();
	assert.equal(await item(page, "시험 고기집").locator(".my-pay-no").count(), 0, "no old reason once paid");
	assert.ok(await fits(page), "fits a phone");
	await shot(page, "my-pay-paid");
	await page.context().close();
	ok("a turned-down report shows its reason; paid meanwhile: refused, and the screen catches up");

	// Someone with nothing to pay.
	const other = await signedIn("m4@example.test");
	await tab(other, "pay");
	await pane(other, "pay").getByText("갚을 돈이 없어요").waitFor();
	assert.equal(await other.locator(".my-pay").count(), 0);
	await other.context().close();
	ok("nothing to pay: said plainly");

	assert.deepEqual(errors, [], "no page error");
	assert.deepEqual(outside, [], "nothing sent outside this computer");
	ok("no page error, nothing sent outside this computer");
} finally {
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
