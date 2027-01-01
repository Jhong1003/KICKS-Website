// Application B-2 end to end on this computer: the application page (astro dev on
// 127.0.0.1:4321) opened through the local recruitment Worker (wrangler dev on
// 127.0.0.1:8798, which also serves /api/recruit) against wrangler's local D1, in
// Chrome via Playwright. Made-up answers only.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/application-b2.browser.mjs
//
// Same local guard as the other recruitment scripts (d1/local_guard.mjs): the
// throwaway local database (wiped at the start and the end), loopback only, no
// Cloudflare credentials. Turnstile's script can't be loaded here, so the browser gets
// a stand-in for it (a tiny window.turnstile that hands out a test token); the real
// widget and Siteverify are NOT checked by this test.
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
const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const SHOTS = "/tmp/apply-b2-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const FAKE = { korean: "테스트지원자", english: "Test Applicant", email: "applicant@example.test", kakao: "test_kakao_01", major: "Statistics", text: "가상 데이터로만 작성한 시험 답변입니다.", other: "가상 기타 설명" };
/** The browser's stand-in for Turnstile: hands out window.__nextToken (default "pass"; null = none) on render and reset. */
const FAKE_TURNSTILE = `(() => {
	let n = 0; const w = {};
	window.__ts = { renders: 0, resets: 0 };
	const give = (id) => { const t = window.__nextToken === undefined ? "pass" : window.__nextToken; if (t) setTimeout(() => w[id].callback(t), 10); };
	window.turnstile = {
		render(el, opts) { const id = "w" + (++n); w[id] = opts; window.__ts.renders++; const b = document.createElement("p"); b.textContent = "[local test check]"; el.append(b); give(id); return id; },
		reset(id) { window.__ts.resets++; give(id); },
	};
})();`;

const portFree = (port) => new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => s.close(() => r(true))); });
for (const p of [4321, 8798]) if (!(await portFree(p))) { console.error(`port ${p} is in use (stop the other server: npx astro dev stop / the recruitment dev script)`); process.exit(1); }

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const setSwitches = (sets) => sql(`${sets.join("; ")}; UPDATE recruitment_settings SET rev = rev + 1 WHERE season = '${SEASON}'`);
const ALL_OPEN = [`UPDATE recruitment_windows SET status = 'open' WHERE season = '${SEASON}'`, `UPDATE recruitment_settings SET paused = 0, open_field_phase = 'before' WHERE season = '${SEASON}'`];
const count = (where = "1") => sql(`SELECT COUNT(*) AS n FROM submissions WHERE ${where}`)[0].n;

// ── Local database, seeded and open ────────────────────────────────────────────
fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
{
	const { getPlatformProxy } = await import("wrangler");
	const { seedRecruitment } = await import("../src/lib/application/definition.js");
	const { updateRecruitment } = await import("../src/lib/application/submit.js");
	const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${RECRUIT_TARGET.persist}/v3` } });
	await seedRecruitment(proxy.env.MEMBERS_DB, SEASON);
	await updateRecruitment(proxy.env.MEMBERS_DB, SEASON, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	await proxy.dispose();
}

// ── Servers ────────────────────────────────────────────────────────────────────
const astroEnv = { ...RECRUIT_ENV, ASTRO_TELEMETRY_DISABLED: "1" };
const pages = spawn(ASTRO, ["dev", "--host", "127.0.0.1", "--port", "4321"], { stdio: ["ignore", "ignore", "ignore"], env: astroEnv, detached: true });
const worker = spawn(WRANGLER, recruitDevArgs(8798), { stdio: ["ignore", "ignore", "ignore"], env: RECRUIT_ENV, detached: true });
const stopAll = () => {
	for (const p of [pages, worker]) { try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ } }
	try { execFileSync(ASTRO, ["dev", "stop"], { stdio: "ignore", env: astroEnv }); } catch { /* not running */ }
};
for (let i = 0; i < 240; i++) {
	try { if ((await fetch(`${BASE}/apply-preview/new-player/`)).ok && (await fetch(`${BASE}/api/recruit/form?season=${SEASON}&form=new_player`)).ok) break; } catch { /* starting */ }
	await new Promise((r) => setTimeout(r, 500));
}

const outside = [];
const consoleLines = [];
const posts = [];
let browser;
const results = [];
const ok = (name) => { results.push(name); console.log(`ok - ${name}`); };

async function newPage({ token, viewport } = {}) {
	const context = await browser.newContext({ viewport: viewport || { width: 360, height: 780 }, locale: "ko-KR" });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (url.startsWith(TURNSTILE_SRC)) return route.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_TURNSTILE });
		if (!/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) { outside.push(url); return route.abort(); }
		return route.continue();
	});
	const page = await context.newPage();
	if (token !== undefined) await page.addInitScript((t) => { window.__nextToken = t; }, token);
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("console", (m) => consoleLines.push(m.text()));
	page.on("request", (r) => { if (r.url().endsWith("/api/recruit/submit")) posts.push(JSON.parse(r.postData() ?? "null")); });
	return { context, page };
}
const open = async (form, opts) => {
	const p = await newPage(opts);
	await p.page.goto(`${BASE}/apply-preview/${form}/`);
	await p.page.waitForSelector('[data-application][data-mode="server"] [data-form]:not([hidden])');
	return p;
};

const q = (id) => `[data-q="${id}"]:not([hidden])`;
const pick = (page, id, code) => page.locator(`${q(id)} input[value="${code}"]`).first().check();
async function fillBasic(page) {
	await page.fill(`${q("korean_name")} [data-field="text"]`, FAKE.korean);
	await page.fill(`${q("english_name")} [data-field="text"]`, FAKE.english);
	await page.fill(`${q("email")} [data-field="text"]`, FAKE.email);
	await page.fill(`${q("kakao_id")} [data-field="text"]`, FAKE.kakao);
	await page.fill(`${q("major")} [data-field="text"]`, FAKE.major);
	await pick(page, "academic_level", "junior");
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
async function toReview(page, form) {
	await fillBasic(page);
	await next(page);
	await fillQuestions(page, form);
	await next(page);
	assert.equal(await step(page), "review");
	await page.waitForFunction(() => window.__ts?.renders >= 1);
}
const submit = (page) => page.locator("[data-submit]").click();
async function received(page) {
	await page.waitForSelector('[data-step="done"]:not([hidden])');
	assert.ok(!/SP27-[0-9A-Z]{4}-[0-9A-Z]{4}/.test(await page.locator('[data-step="done"]').innerText()), "no reference number on the screen");
	return sql("SELECT reference FROM submissions ORDER BY submitted_at DESC, rowid DESC LIMIT 1")[0].reference;
}
const sendMsg = (page) => page.locator("[data-send-msg]:not([hidden])").innerText();
const REF = /^SP27-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

try {
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"] });

	// ── Each form: from the server's definition to a reference number ─────────
	for (const form of ["new-player", "new-manager", "returning-player", "returning-manager"]) {
		const { context, page } = await open(form);
		assert.equal(await page.locator('[data-banner="server"]').isVisible(), true);
		assert.equal(await page.locator("[data-preview-states]").isVisible(), false);
		await toReview(page, form);
		await page.screenshot({ path: `${SHOTS}/${form}-review.png`, fullPage: true });
		const before = count();
		await submit(page);
		const ref = await received(page);
		assert.match(ref, REF);
		assert.equal(await page.locator("[data-local-receipt]").isVisible(), false);
		assert.equal(count() - before, 1);
		assert.equal(sql(`SELECT form_code FROM submissions WHERE reference = '${ref}'`)[0].form_code, form.replace("-", "_"));
		assert.equal(await page.locator(`${q("english_name")} [data-field="text"]`).count(), 1);
		assert.equal(await page.locator(`${q("english_name")} [data-field="text"]`).inputValue(), "", "answers cleared after the receipt");
		await page.screenshot({ path: `${SHOTS}/${form}-receipt.png`, fullPage: true });
		await context.close();
	}
	ok("each form: loaded from the local server, submitted, no reference number shown, one row each, answers cleared");

	// ── Two quick presses ──────────────────────────────────────────────────────
	{
		const { context, page } = await open("returning-player");
		await toReview(page, "returning-player");
		const before = count(), sent = posts.length;
		await page.evaluate(() => { const b = document.querySelector("[data-submit]"); b.click(); b.click(); b.click(); });
		await received(page);
		assert.equal(posts.length - sent, 1, "one request");
		assert.equal(count() - before, 1, "one application");
		await context.close();
	}
	ok("pressing submit three times quickly: one request, one application");

	// ── The answer is lost after the server saved it ──────────────────────────
	{
		const { context, page } = await open("new-manager");
		await toReview(page, "new-manager");
		const before = count(), sent = posts.length;
		let lost = false;
		await page.route("**/api/recruit/submit", async (route) => {
			if (lost) return route.continue();
			lost = true;
			await route.fetch(); // the server saves it...
			return route.abort(); // ...and the page never hears back
		});
		await submit(page);
		await page.waitForSelector("[data-send-msg]:not([hidden])");
		assert.match(await sendMsg(page), /접수 여부를 확인하지 못했습니다/);
		assert.equal(count() - before, 1, "already saved once");
		await page.waitForFunction(() => window.__ts.resets >= 1);
		await submit(page);
		const ref = await received(page);
		assert.equal(count() - before, 1, "still one");
		const mine = posts.slice(sent);
		assert.equal(mine.length, 2);
		assert.equal(mine[0].idempotencyKey, mine[1].idempotencyKey, "the same key");
		assert.deepEqual(mine[0].answers, mine[1].answers, "the same answers");
		assert.equal(sql(`SELECT COUNT(*) AS n FROM submissions WHERE reference = '${ref}'`)[0].n, 1);
		await context.close();
	}
	ok("answer lost after saving: the page offers to send again, same key and answers, the first reference, one row");

	// ── Turnstile: none yet, then a failed one, then a good one ────────────────
	{
		const { context, page } = await open("returning-manager", { token: null });
		await fillBasic(page); await next(page); await fillQuestions(page, "returning-manager"); await next(page);
		await page.waitForFunction(() => window.__ts?.renders >= 1);
		const sent = posts.length;
		await submit(page);
		assert.match(await sendMsg(page), /보안 확인을 완료해 주세요/);
		assert.equal(posts.length, sent, "nothing sent without a token");
		await page.evaluate(() => { window.__nextToken = "fail"; window.turnstile.reset("w1"); });
		await page.waitForTimeout(50);
		await submit(page);
		await page.waitForFunction(() => document.querySelector("[data-send-msg]")?.textContent.includes("보안 확인이 만료되었거나"));
		await page.evaluate(() => { window.__nextToken = "pass"; window.turnstile.reset("w1"); });
		await page.waitForTimeout(50);
		await submit(page);
		await received(page);
		const mine = posts.slice(sent);
		assert.equal(mine.length, 2);
		assert.deepEqual(mine.map((p) => p.turnstileToken), ["fail", "pass"]);
		assert.equal(mine[0].idempotencyKey, mine[1].idempotencyKey, "a new token, the same key");
		await context.close();
	}
	ok("Turnstile: no token = nothing sent; a failed check = message, then the same key with a new token is accepted");

	// ── A switch flips while filling: Open Field closes ───────────────────────
	{
		const { context, page } = await open("new-player");
		await toReview(page, "new-player");
		const revBefore = sql(`SELECT rev FROM recruitment_settings`)[0].rev;
		setSwitches([`UPDATE recruitment_settings SET open_field_phase = 'after' WHERE season = '${SEASON}'`]);
		const sent = posts.length, before = count();
		await submit(page);
		await page.waitForSelector("[data-notice]:not([hidden])");
		assert.match(await page.locator("[data-notice]").innerText(), /모집 정보가 변경되었습니다/);
		assert.equal(await step(page), "questions", "the Open Field answer no longer fits: back to its question");
		assert.equal(await page.locator(`${q("open_field_availability")} [data-error]`).isVisible(), true);
		assert.match(await page.locator(`${q("open_field_availability")} legend`).innerText(), /참여하셨나요/);
		assert.equal(await page.locator(`${q("motivation")} [data-field="text"]`).inputValue(), FAKE.text, "the other answers kept");
		await pick(page, "open_field_availability", "no");
		await page.fill(`${q("open_field_absence_reason")} [data-field="text"]`, FAKE.text);
		await next(page);
		await page.waitForFunction(() => !document.querySelector('[data-step="review"]').hidden);
		await page.waitForTimeout(50);
		await submit(page);
		const ref = await received(page);
		const mine = posts.slice(sent);
		assert.equal(mine.length, 2);
		assert.notEqual(mine[0].idempotencyKey, mine[1].idempotencyKey, "new answers and rev: a new key");
		assert.equal(mine[1].rev, revBefore + 1);
		assert.equal(count() - before, 1);
		assert.equal(sql(`SELECT open_field_phase FROM submissions WHERE reference = '${ref}'`)[0].open_field_phase, "after");
		setSwitches(ALL_OPEN);
		await context.close();
	}
	ok("Open Field switched while filling: 409, notice, answers kept, the changed question flagged, new key, accepted as 'after'");

	// ── Closed while filling ───────────────────────────────────────────────────
	{
		const { context, page } = await open("returning-player");
		await toReview(page, "returning-player");
		setSwitches([`UPDATE recruitment_windows SET status = 'closed' WHERE season = '${SEASON}' AND track = 'returning_player'`]);
		const before = count();
		await submit(page);
		await page.waitForSelector('[data-state-msg="closed"]:not([hidden])');
		assert.equal(await page.locator("[data-form]").isHidden(), true);
		assert.equal(count(), before);
		setSwitches(ALL_OPEN);
		await context.close();
	}
	ok("recruitment closed while filling: the closed message, nothing saved");

	// ── Only the returning player form open ────────────────────────────────────
	{
		setSwitches([`UPDATE recruitment_windows SET status = CASE track WHEN 'returning_player' THEN 'open' ELSE 'scheduled' END WHERE season = '${SEASON}'`]);
		for (const slug of ["new-player", "new-manager", "returning-manager"]) {
			const { context, page } = await newPage();
			await page.goto(`${BASE}/apply-preview/${slug}/`);
			await page.waitForSelector('[data-state-msg="scheduled"]:not([hidden])');
			assert.equal(await page.locator("[data-form]").isHidden(), true, slug);
			await context.close();
		}
		const { context, page } = await open("returning-player");
		await toReview(page, "returning-player");
		const before = count();
		await submit(page);
		assert.match(await received(page), REF);
		assert.equal(count() - before, 1);
		await context.close();
		setSwitches(ALL_OPEN);
	}
	ok("only the returning player form open: it takes an application, the other three say not open yet");

	// ── A check only the server makes (422) lands on its question ──────────────
	{
		const { context, page } = await open("new-manager");
		await toReview(page, "new-manager");
		let tamper = true;
		await page.route("**/api/recruit/submit", (route) => {
			if (!tamper) return route.continue();
			tamper = false;
			const body = JSON.parse(route.request().postData());
			delete body.answers.email;
			return route.continue({ postData: JSON.stringify(body) });
		});
		const before = count();
		await submit(page);
		await page.waitForSelector(`${q("email")} [data-error]:not([hidden])`);
		assert.equal(await step(page), "basic");
		assert.equal(count(), before);
		await next(page); await next(page);
		await page.waitForTimeout(50);
		await submit(page);
		assert.match(await received(page), REF);
		await context.close();
	}
	ok("a server-only error (422) is shown on its question; sent again unchanged, it is accepted");

	// ── Manager teams: closed and scheduled teams can be picked (F07, D9) ──────
	{
		setSwitches([
			`UPDATE recruitment_windows SET status = 'closed' WHERE season = '${SEASON}' AND track = 'pr'`,
			`UPDATE recruitment_windows SET status = 'scheduled' WHERE season = '${SEASON}' AND track = 'club'`,
		]);
		const { context, page } = await open("new-manager");
		assert.equal(await page.locator(`${q("preferred_teams")} [data-option="pr"][data-closed]`).count(), 1, "pr marked closed");
		assert.equal(await page.locator(`${q("preferred_teams")} [data-option="club"][data-closed]`).count(), 0, "scheduled: no note");
		await fillBasic(page); await next(page);
		await fillQuestions(page, "new-manager");
		await pick(page, "preferred_teams", "club");
		await next(page);
		await page.waitForFunction(() => window.__ts?.renders >= 1);
		await submit(page);
		const ref = await received(page);
		const tracks = sql(`SELECT group_concat(track) AS t FROM (SELECT track FROM selection_tracks WHERE submission_id = (SELECT submission_id FROM submissions WHERE reference = '${ref}') ORDER BY track)`)[0].t;
		assert.equal(tracks, "club,pr");
		setSwitches(ALL_OPEN);
		await context.close();
	}
	ok("manager teams: a closed team is marked and can be picked, a scheduled team can be picked; tracks for both");

	// ── Language switch, storage, network, console ─────────────────────────────
	{
		const { context, page } = await open("new-player");
		await page.fill(`${q("english_name")} [data-field="text"]`, FAKE.english);
		await page.evaluate(() => window.kicksSetLang("en"));
		assert.equal(await page.locator(`${q("english_name")} [data-field="text"]`).inputValue(), FAKE.english);
		assert.match(await page.locator(`${q("english_name")} label`).innerText(), /[A-Za-z]/);
		const stored = await page.evaluate(async () => ({
			local: Object.keys(localStorage).filter((k) => k !== "kicks-lang"),
			session: Object.keys(sessionStorage),
			cookie: document.cookie,
			idb: (await indexedDB.databases?.())?.length ?? 0,
			url: location.href,
		}));
		assert.deepEqual(stored, { local: [], session: [], cookie: "", idb: 0, url: `${BASE}/apply-preview/new-player/` });
		await context.close();
	}
	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	const secrets = Object.values(FAKE);
	assert.ok(!consoleLines.some((l) => secrets.some((s) => l.includes(s))), "no answer in the console");
	ok("EN/한 keeps answers; nothing in storage, cookies or the URL; no request outside 127.0.0.1 (Turnstile stand-in only); no answer in the console");
} finally {
	await browser?.close();
	stopAll();
	await new Promise((r) => setTimeout(r, 1500));
	fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
}
console.log(`${results.length} checks passed (local D1 only; the local state was wiped). Screenshots: ${SHOTS}`);
