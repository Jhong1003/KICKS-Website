// Application A local preview in a real browser (Chrome via Playwright). Starts its own
// `astro dev` on 127.0.0.1 (the preview pages exist only in dev), blocks every request
// that isn't to that server, and fills the four forms with made-up data only.
// Run: PLAYWRIGHT_MODULE=<path to playwright or playwright-core index.mjs> node tests/application.browser.mjs
// Screenshots go to APPLY_SHOTS (default /tmp/apply-shots).
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const SHOTS = process.env.APPLY_SHOTS || "/tmp/apply-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const FAKE = {
	korean: "테스트지원자",
	english: "Test Applicant",
	email: "applicant@example.test",
	kakao: "test_kakao_01",
	major: "Statistics",
	text: "가상 데이터로만 작성한 시험 답변입니다.",
	other: "가상 기타 설명",
};
const SECRETS = Object.values(FAKE);

const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
// Its own process group, so stopping it also stops anything it started.
const dev = spawn("node_modules/.bin/astro", ["dev", "--host", "127.0.0.1", "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" } });
// Astro may move the server to the background on its own, so stop it the Astro way too.
const stopDev = () => {
	try { process.kill(-dev.pid, "SIGTERM"); } catch {}
	try { execFileSync("node_modules/.bin/astro", ["dev", "stop"], { stdio: "ignore" }); } catch {}
};
let devLog = "";
dev.stdout.on("data", (d) => { devLog += d; });
dev.stderr.on("data", (d) => { devLog += d; });
const base = `http://127.0.0.1:${port}`;
// Astro keeps one dev server per project: stop any other first (`npx astro dev stop`).
await new Promise((r) => setTimeout(r, 1500));
if (devLog.includes("already running")) { stopDev(); throw new Error("Another astro dev server is running for this project; stop it with `npx astro dev stop` and run again."); }
// Ready once the first preview page answers (the first request also compiles it).
for (let i = 0; i < 240; i++) {
	try { if ((await fetch(`${base}/apply-preview/new-player/`)).ok) break; } catch {}
	await new Promise((r) => setTimeout(r, 500));
}

const outside = [];
const nonGet = [];
const consoleLines = [];
let browser;
const results = [];
const ok = (name) => { results.push(name); console.log(`ok - ${name}`); };

async function newPage(opts = {}) {
	const context = await browser.newContext({ viewport: opts.viewport || { width: 360, height: 780 }, javaScriptEnabled: opts.js !== false, locale: "ko-KR" });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (!url.startsWith(base)) { outside.push(url); return route.abort(); }
		if (route.request().method() !== "GET") nonGet.push(url);
		return route.continue();
	});
	const page = await context.newPage();
	// Astro's dev toolbar floats over the buttons in screenshots; it is dev-only anyway.
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("console", (m) => consoleLines.push(m.text()));
	return { context, page };
}

const q = (id) => `[data-q="${id}"]:not([hidden])`;
async function pick(page, id, code) { await page.locator(`${q(id)} input[value="${code}"]`).first().check(); }
async function fillBasic(page) {
	await page.fill(`${q("korean_name")} [data-field="text"]`, FAKE.korean);
	await page.fill(`${q("english_name")} [data-field="text"]`, FAKE.english);
	await page.fill(`${q("email")} [data-field="text"]`, FAKE.email);
	await page.fill(`${q("kakao_id")} [data-field="text"]`, FAKE.kakao);
	await page.fill(`${q("major")} [data-field="text"]`, FAKE.major);
	await pick(page, "academic_level", "exchange");
	await pick(page, "graduation_term", "fall");
	await page.selectOption(`${q("graduation_term")} [data-field="year"]`, "2028");
}
async function fillQuestions(page, form) {
	if (form === "new-player") {
		await pick(page, "primary_position", "mf");
		await pick(page, "secondary_positions", "df");
		await pick(page, "soccer_experience", "casual");
		await pick(page, "self_rated_skill", "3");
		await pick(page, "match_availability", "four");
		await pick(page, "open_field_availability", "depends");
		await page.fill(`${q("open_field_absence_reason")} [data-field="text"]`, FAKE.text);
		await page.fill(`${q("motivation")} [data-field="text"]`, FAKE.text);
		await pick(page, "discovery_source", "other");
		await page.fill(`${q("discovery_source")} [data-field="other"]`, FAKE.other);
		await pick(page, "expectations", "friends");
	} else if (form === "new-manager") {
		await pick(page, "discovery_source", "instagram");
		await pick(page, "preferred_teams", "pr");
		await pick(page, "has_camera", "yes");
		await page.fill(`${q("motivation")} [data-field="text"]`, FAKE.text);
		await pick(page, "activity_availability", "three");
		await pick(page, "off_match_availability", "yes");
		await pick(page, "desired_activity_type", "dual");
	} else if (form === "returning-player") {
		await pick(page, "match_availability", "one_two");
		await pick(page, "open_field_availability", "no");
		await pick(page, "previous_satisfaction", "4");
	} else {
		await pick(page, "preferred_teams", "match");
		await pick(page, "activity_availability", "four");
		await pick(page, "off_match_availability", "depends");
		await pick(page, "desired_activity_type", "manager_only");
	}
}
const step = (page) => page.locator("[data-step]:not([hidden])").getAttribute("data-step");
const next = (page) => page.locator("[data-step]:not([hidden]) [data-next]").click();
const fieldValues = (page) => page.$$eval("[data-application] input, [data-application] textarea, [data-application] select", (els) =>
	els.map((e) => (e.type === "checkbox" || e.type === "radio" ? (e.checked ? e.value : "") : e.value)).filter(Boolean));

try {
	// Chrome's own background calls (sign-in, updates) are not the page's; keep them off too.
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"] });

	// ── Every form, phone and desktop: fill, review, local receipt, everything cleared ──
	for (const form of ["new-player", "new-manager", "returning-player", "returning-manager"]) {
		for (const [size, viewport] of [["mobile", { width: 360, height: 780 }], ["desktop", { width: 1280, height: 900 }]]) {
			const { context, page } = await newPage({ viewport });
			await page.goto(`${base}/apply-preview/${form}/`);
			await page.waitForSelector("[data-form]:not([hidden])");
			const startUrl = page.url();
			await page.screenshot({ path: `${SHOTS}/${form}-${size}-1-start.png`, fullPage: true });
			await fillBasic(page);
			await page.screenshot({ path: `${SHOTS}/${form}-${size}-2-basic.png`, fullPage: true });
			await next(page);
			assert.equal(await step(page), "questions");
			await fillQuestions(page, form);
			await page.screenshot({ path: `${SHOTS}/${form}-${size}-3-questions.png`, fullPage: true });
			await next(page);
			assert.equal(await step(page), "review");
			const review = await page.locator("[data-review]").innerText();
			assert.ok(review.includes(FAKE.email) && review.includes(FAKE.english), "review shows the answers");
			await page.screenshot({ path: `${SHOTS}/${form}-${size}-4-review.png`, fullPage: true });
			if (size === "mobile") {
				const widths = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
				assert.ok(widths[0] <= widths[1], `${form}: no sideways scroll at 360px (${widths})`);
			}
			await page.locator("[data-submit]").click();
			assert.equal(await step(page), "done");
			assert.ok((await page.locator("[data-step=done]").innerText()).includes("LOCAL-TEST"));
			await page.screenshot({ path: `${SHOTS}/${form}-${size}-5-receipt.png`, fullPage: true });
			assert.deepEqual(await fieldValues(page), [], "answers cleared after the local receipt");
			assert.equal(page.url(), startUrl, "URL unchanged");
			await context.close();
		}
		ok(`${form}: phone and desktop, fill → review → LOCAL-TEST, answers cleared, URL unchanged`);
	}

	// ── Language switch, going back, and editing from review keep the answers ──
	{
		const { context, page } = await newPage();
		await page.goto(`${base}/apply-preview/new-player/`);
		await page.waitForSelector("[data-form]:not([hidden])");
		await fillBasic(page);
		await page.evaluate(() => window.kicksSetLang("en", false));
		assert.equal(await page.inputValue(`${q("english_name")} [data-field="text"]`), FAKE.english);
		await page.evaluate(() => window.kicksSetLang("ko", false));
		assert.equal(await page.inputValue(`${q("korean_name")} [data-field="text"]`), FAKE.korean);
		await next(page);
		await fillQuestions(page, "new-player");
		await page.locator("[data-step=questions] [data-back]").click();
		assert.equal(await page.inputValue(`${q("email")} [data-field="text"]`), FAKE.email);
		await next(page);
		assert.equal(await page.inputValue(`${q("motivation")} [data-field="text"]`), FAKE.text);
		await next(page);
		await page.locator(".app-edit").first().click();
		assert.equal(await step(page), "basic");
		assert.equal(await page.inputValue(`${q("major")} [data-field="text"]`), FAKE.major);
		await context.close();
		ok("EN/한 switch, back, and edit-from-review keep every answer");
	}

	// ── Errors: summary, field messages, focus on the first one ──
	{
		const { context, page } = await newPage();
		await page.goto(`${base}/apply-preview/new-player/`);
		await page.waitForSelector("[data-form]:not([hidden])");
		await next(page);
		assert.equal(await step(page), "basic");
		assert.equal(await page.locator("[data-summary]").isVisible(), true);
		assert.equal(await page.evaluate(() => document.activeElement?.id), "aq-korean_name");
		assert.ok((await page.locator("[data-summary-list] li").count()) >= 7);
		await page.screenshot({ path: `${SHOTS}/errors-mobile.png`, fullPage: true });
		await page.locator(`${q("korean_name")} [data-field="na"]`).check();
		assert.equal(await page.locator(`${q("korean_name")} [data-field="text"]`).isDisabled(), true);
		await page.fill(`${q("email")} [data-field="text"]`, "not-an-email");
		await next(page);
		assert.ok((await page.locator(`${q("email")} [data-error]`).innerText()).length > 0);
		assert.equal(await page.locator(`${q("korean_name")} [data-error]`).isVisible(), false);
		// Graduation: "undecided" hides the year; Spring/Summer 2027 can't be picked in an FA27 recruit — here SP27, so all allowed.
		await pick(page, "graduation_term", "undecided");
		assert.equal(await page.locator(`${q("graduation_term")} [data-year-box]`).isVisible(), false);
		await pick(page, "academic_level", "exchange");
		assert.equal(await page.locator(`${q("graduation_term")} [data-exchange-note]`).isVisible(), true);
		await pick(page, "academic_level", "junior");
		assert.equal(await page.locator(`${q("graduation_term")} [data-exchange-note]`).isVisible(), false);
		// Text over the limit: counter in code points, error on Next.
		await page.fill(`${q("english_name")} [data-field="text"]`, "😀".repeat(51));
		assert.equal(await page.locator(`${q("english_name")} [data-count]`).innerText(), "51");
		await next(page);
		assert.ok((await page.locator(`${q("english_name")} [data-error]`).innerText()).includes("50"));
		await context.close();
		ok("errors: summary, messages per question, focus to first; Not applicable, undecided, exchange note, 50-char limit by code points");
	}

	// ── Conditions: experience, positions, camera, Open Field before/after ──
	{
		const { context, page } = await newPage();
		await page.goto(`${base}/apply-preview/new-player/`);
		await page.waitForSelector("[data-form]:not([hidden])");
		await fillBasic(page);
		await next(page);
		await pick(page, "soccer_experience", "casual");
		await pick(page, "soccer_experience", "none");
		assert.equal(await page.locator(`${q("soccer_experience")} input[value=casual]`).isChecked(), false, "none stands alone");
		await pick(page, "primary_position", "gk");
		assert.equal(await page.locator(`${q("secondary_positions")} input[value=gk]`).isDisabled(), true);
		assert.equal(await page.locator(q("open_field_absence_reason")).count(), 0, "reason hidden until needed");
		await pick(page, "open_field_availability", "no");
		assert.equal(await page.locator(q("open_field_absence_reason")).isVisible(), true);
		await pick(page, "open_field_availability", "yes");
		assert.equal(await page.locator(q("open_field_absence_reason")).count(), 0);
		await context.close();

		const after = await newPage();
		await after.page.goto(`${base}/apply-preview/new-player/?openField=after`);
		await after.page.waitForSelector("[data-form]:not([hidden])");
		await fillBasic(after.page);
		await next(after.page);
		const label = await after.page.locator(`${q("open_field_availability")} legend`).innerText();
		assert.ok(label.includes("참여하셨나요"), label);
		assert.equal(await after.page.locator(`${q("open_field_availability")} input[value=depends]`).count(), 0);
		await pick(after.page, "open_field_availability", "no");
		assert.ok((await after.page.locator(`${q("open_field_absence_reason")} label`).innerText()).includes("참여하지 못한"));
		await after.page.screenshot({ path: `${SHOTS}/new-player-mobile-open-field-after.png`, fullPage: true });
		await after.context.close();

		const mgr = await newPage();
		await mgr.page.goto(`${base}/apply-preview/new-manager/?pr=closed`);
		await mgr.page.waitForSelector("[data-form]:not([hidden])");
		await fillBasic(mgr.page);
		await next(mgr.page);
		assert.equal(await mgr.page.locator(q("has_camera")).count(), 0);
		await pick(mgr.page, "preferred_teams", "pr");
		assert.equal(await mgr.page.locator(`${q("preferred_teams")} [data-option=pr] .app-team-closed:visible`).count() > 0, true);
		assert.equal(await mgr.page.locator(q("has_camera")).isVisible(), true);
		await mgr.page.screenshot({ path: `${SHOTS}/new-manager-mobile-pr-closed.png`, fullPage: true });
		await mgr.context.close();
		ok("conditions: none-only experience, no repeat of primary, Open Field reason before/after, closed PR still selectable, camera only with PR");
	}

	// ── V01 privacy notice: summary on the first step, details folded, help by free text ──
	{
		for (const [lang, title, more, email] of [["ko", "개인정보 안내", "자세히", "kicks.uiuc@gmail.com"], ["en", "Privacy notice", "Details", "kicks.uiuc@gmail.com"]]) {
			const { context, page } = await newPage({ viewport: { width: 360, height: 780 } });
			await page.addInitScript((l) => localStorage.setItem("kicks-lang", l), lang);
			await page.goto(`${base}/apply-preview/new-player/`);
			await page.waitForSelector("[data-form]:not([hidden])");
			const box = page.locator(`[data-privacy] [data-lang=${lang}]`);
			assert.equal(await step(page), "basic");
			assert.ok((await box.first().innerText()).includes(title), `${lang}: title`);
			const summary = await box.nth(1).innerText();
			assert.ok(summary.includes(email), `${lang}: email in the summary`);
			const details = page.locator("[data-privacy] details");
			assert.equal(await details.evaluate((d) => d.open), false, "details folded at first");
			const items = page.locator(`[data-privacy] li[data-lang=${lang}]`);
			assert.equal(await items.count(), 9);
			assert.equal(await items.first().isVisible(), false, "items hidden while folded");
			await page.locator(`[data-privacy] summary [data-lang=${lang}]`).filter({ hasText: more }).click();
			assert.equal(await items.first().isVisible(), true, "items shown when opened");
			const widths = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
			assert.ok(widths[0] <= widths[1], `${lang}: no sideways scroll with the notice open (${widths})`);
			await page.screenshot({ path: `${SHOTS}/privacy-${lang}-mobile.png`, fullPage: true });
			await fillBasic(page);
			await next(page);
			const help = page.locator(`[data-q=motivation] .app-help--sensitive[data-lang=${lang}]`);
			assert.equal(await help.count(), 1, `${lang}: sensitive-info help by the long answer`);
			assert.ok((await help.innerText()).includes("UIN"));
			await context.close();
		}
		ok("V01 notice: summary and title on the first step in KO and EN, details folded then opened, 9 items, no sideways scroll; sensitive-info help by free text");
	}

	// ── Recruiting states ──
	for (const [form, query, state] of [
		["new-player", "?player=closed", "closed"],
		["new-player", "?player=scheduled", "scheduled"],
		["returning-manager", "?pr=closed&club=closed&match=closed", "closed"],
		["new-manager", "?paused=1", "paused"],
	]) {
		const { context, page } = await newPage();
		await page.goto(`${base}/apply-preview/${form}/${query}`);
		await page.waitForSelector(`[data-state-msg="${state}"]:not([hidden])`);
		assert.equal(await page.locator("[data-form]").isVisible(), false);
		assert.equal(await page.locator('a[href*="docs.google"], a[href*="forms.gle"]').count(), 0, "no backup form link");
		await page.screenshot({ path: `${SHOTS}/state-${state}-${form}.png`, fullPage: true });
		await context.close();
	}
	ok("states: closed, scheduled, all manager teams closed, paused — form hidden, no backup link");

	// ── Keyboard only (returning player, desktop) ──
	{
		const { context, page } = await newPage({ viewport: { width: 1280, height: 900 } });
		await page.goto(`${base}/apply-preview/returning-player/`);
		await page.waitForSelector("[data-form]:not([hidden])");
		const tabTo = async (selector) => {
			for (let i = 0; i < 250; i++) {
				if (await page.evaluate((s) => document.activeElement?.matches(s), selector)) return;
				await page.keyboard.press("Tab");
			}
			throw new Error(`keyboard never reached ${selector}`);
		};
		const typeIn = async (selector, text) => { await tabTo(selector); await page.keyboard.type(text); };
		// Radios: Tab into the group, then arrow keys to the choice (as a keyboard user does).
		const radio = async (group, value) => {
			await tabTo(`${group} input[type=radio]`);
			for (let i = 0; i < 10; i++) {
				if (await page.evaluate((v) => document.activeElement?.value === v, value)) return page.keyboard.press("Space");
				await page.keyboard.press("ArrowDown");
			}
			throw new Error(`arrows never reached ${value}`);
		};
		await typeIn("#aq-korean_name", "키보드");
		await typeIn("#aq-english_name", "Keyboard Test");
		await typeIn("#aq-email", "keys@example.test");
		await typeIn("#aq-kakao_id", "keys_01");
		await typeIn("#aq-major", "Math");
		await radio('[data-q="academic_level"]', "freshman");
		await radio('[data-q="graduation_term"]', "undecided");
		await tabTo("[data-step=basic] [data-next]");
		await page.keyboard.press("Enter");
		assert.equal(await step(page), "questions");
		await radio('[data-q="match_availability"]', "four");
		await radio('[data-q="open_field_availability"]:not([hidden])', "yes");
		await tabTo("[data-step=questions] [data-next]");
		await page.keyboard.press("Enter");
		assert.equal(await step(page), "review");
		await tabTo("[data-submit]");
		await page.keyboard.press("Enter");
		assert.equal(await step(page), "done");
		await context.close();
		ok("keyboard only: returning player from first field to LOCAL-TEST");
	}

	// ── Enter in a text field, back/forward cache, leaving, storage ──
	{
		const { context, page } = await newPage();
		await page.goto(`${base}/apply-preview/new-player/`);
		await page.waitForSelector("[data-form]:not([hidden])");
		const url = page.url();
		await page.fill(`${q("english_name")} [data-field="text"]`, FAKE.english);
		await page.press(`${q("english_name")} [data-field="text"]`, "Enter");
		await page.evaluate(() => document.querySelector("[data-form]").requestSubmit());
		assert.equal(page.url(), url, "Enter / requestSubmit don't navigate");
		// Page restored from the back/forward cache: answers must be gone.
		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
		assert.deepEqual(await fieldValues(page), []);
		// Leaving with unsent answers asks first (and keeps nothing).
		await page.fill(`${q("english_name")} [data-field="text"]`, FAKE.english);
		let asked = false;
		page.once("dialog", async (d) => { asked = d.type() === "beforeunload"; await d.accept(); });
		await page.click("body");
		await page.goto(`${base}/apply-preview/new-manager/`, { waitUntil: "load" }).catch(() => {});
		assert.equal(asked, true, "beforeunload warning");
		const stored = await page.evaluate(async () => ({
			local: JSON.stringify({ ...localStorage }),
			session: JSON.stringify({ ...sessionStorage }),
			cookie: document.cookie,
			idb: indexedDB.databases ? JSON.stringify(await indexedDB.databases()) : "[]",
		}));
		for (const s of SECRETS) assert.ok(!JSON.stringify(stored).includes(s), `nothing stored: ${s}`);
		await context.close();
		ok("Enter/requestSubmit don't submit, back/forward restore clears, leaving warns, nothing in local/session storage, cookies or IndexedDB");
	}

	// ── Without JavaScript the form never shows ──
	{
		const { context, page } = await newPage({ js: false });
		await page.goto(`${base}/apply-preview/new-player/`);
		assert.equal(await page.locator("[data-form]").isVisible(), false);
		assert.ok((await page.locator("noscript").count()) >= 1);
		await context.close();
		ok("JavaScript off: form stays hidden, nothing to submit");
	}

	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	assert.deepEqual(nonGet.filter((u) => u.includes("apply-preview")), [], "no POST/PUT from the form");
	for (const s of SECRETS) assert.ok(!consoleLines.join("\n").includes(s), `console never shows ${s}`);
	ok(`no request outside 127.0.0.1 (analytics included), no form POST, no answer in the console`);
	console.log(`\n${results.length} checks passed. Screenshots: ${SHOTS}`);
} finally {
	await browser?.close();
	stopDev();
}
