// Recruitment Admin-1 end to end on this computer: the recruiting admin page (astro dev on
// 127.0.0.1:4321) opened through the local recruitment Worker (wrangler dev on
// 127.0.0.1:8798, which serves /api/recruit and /api/recruit/admin) against wrangler's
// local D1, in Chrome via Playwright. Made-up people (<code>@example.test) and made-up
// applicants only. The sign-in is the local Worker's stand-in (cookie kicks-local-as).
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/recruit-admin.browser.mjs
//
// Same local guard as the other recruitment scripts (d1/local_guard.mjs): the throwaway
// local database (wiped at the start and the end), loopback only, no Cloudflare
// credentials. Real Access is NOT checked here (tests/recruit-admin.test.mjs checks that
// the API's default sign-in has no stand-in).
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
const SHOTS = "/tmp/recruit-admin-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const portFree = (port) => new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => s.close(() => r(true))); });
for (const p of [4321, 8798]) if (!(await portFree(p))) { console.error(`port ${p} is in use (stop the other server first)`); process.exit(1); }

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const count = (table, where = "1") => sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;

const SECRET = { email: "secret.applicant@example.com", kakao: "kakao_secret_1", major: "Secret Major", opinion: "Secret opinion text." };
const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: SECRET.email, kakao_id: SECRET.kakao,
	major: SECRET.major, academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
};
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
		discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["club"] }, has_camera: { choice: "no" },
		motivation: "Made-up reason.", activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "manager_only" } },
	returning_player: { ...COMMON, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, previous_satisfaction: { choice: "4" }, improvement_feedback: SECRET.opinion },
};
const PEOPLE = { H: ["H"], V: ["V"], MD: ["MD"], PR: ["PR"], CT: ["CL"], MEMBER: [], OLD: ["V"] };
const refs = {};

// ── Local database: forms open, made-up staff, three made-up applications ──────────
fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
{
	const { getPlatformProxy } = await import("wrangler");
	const { seedRecruitment } = await import("../src/lib/application/definition.js");
	const { updateRecruitment, submitApplication } = await import("../src/lib/application/submit.js");
	const { createMember, grantRole, assign, setTerm } = await import("../src/lib/members/writes.js");
	const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${RECRUIT_TARGET.persist}/v3` } });
	const db = proxy.env.MEMBERS_DB;
	await seedRecruitment(db, SEASON);
	await updateRecruitment(db, SEASON, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	const run = (pairs) => db.batch(pairs.map(([s, p]) => db.prepare(s).bind(...p)));
	const at = new Date().toISOString();
	let n = 0;
	for (const [code, roles] of Object.entries(PEOPLE)) {
		const memberId = `M_TEST${code.padEnd(12, "0")}`;
		await run(createMember({ memberId, displayName: `Test ${code}`, email: `${code.toLowerCase()}@example.test`, season: SEASON, by: "setup", at, writeId: `t${++n}` }));
		for (const role of roles) await run(grantRole({ memberId, season: SEASON, role, by: "setup", at, writeId: `t${++n}` }));
		if (code === "CT") await run(assign({ memberId, season: SEASON, kind: "contact", scope: "club", by: "setup", at, writeId: `t${++n}` }));
		if (code === "OLD") await run(setTerm({ memberId, season: SEASON, status: "inactive", from: "active", by: "setup", at, writeId: `t${++n}` }));
	}
	let k = 0;
	for (const form of Object.keys(SAMPLE)) {
		const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(SEASON).first()).rev;
		const r = await submitApplication(db, { idempotencyKey: `browser-admin-key-${String(++k).padStart(10, "0")}`, season: SEASON, form, version: 1, rev, answers: SAMPLE[form], turnstileToken: "pass" },
			{ verifyTurnstile: async () => ({ ok: true }) });
		assert.equal(r.status, 200, JSON.stringify(r.body));
		refs[form] = r.body.reference;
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

const outside = [];
const consoleLines = [];
const failed = []; // HTTP errors outside the admin API (whose 4xx answers are expected)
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
	page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") consoleLines.push(`${code}: ${m.text()}`); });
	page.on("pageerror", (e) => consoleLines.push(`${code}: ${e.message}`));
	page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/api/recruit/admin/")) failed.push(`${r.status()} ${r.url()}`); });
	await page.goto(ADMIN);
	await page.waitForFunction(() => !document.getElementById("ra-body").hidden || !document.getElementById("ra-error").hidden);
	return { context, page };
}
const tab = (page, name) => page.click(`[data-tab="${name}"]`);
async function openApp(page, reference) {
	await tab(page, "apps");
	await page.waitForSelector(".ra-row");
	await page.click(`.ra-row:has-text("${reference}")`);
	await page.waitForSelector(`#ra-detail h2:text("${reference}")`);
	return page.locator("#ra-detail").innerText();
}
/** A direct API call from this person's browser, bypassing the page's buttons. */
const direct = (page, path, body) => page.evaluate(async ([p, b]) => {
	const r = await fetch(`/api/recruit/admin/${p}`, b === null ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Recruit-Admin": "1" }, body: JSON.stringify(b) });
	return r.status;
}, [path, body ?? null]);

try {
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"] });

	// ── President: everything, every part of an application ──────────────────────
	{
		const { context, page } = await as("H");
		assert.match(await page.locator("#ra-me").innerText(), /역할: 회장 .*학업.*연락처.*기존 선수 의견/);
		assert.equal(await page.locator("#ra-tab-edit").isVisible(), true);
		await page.screenshot({ path: `${SHOTS}/01-status-desktop.png`, fullPage: true });
		const text = await openApp(page, refs.returning_player);
		for (const s of Object.values(SECRET)) assert.ok(text.includes(s), `president sees ${s}`);
		assert.match(text, /2028년 가을/);
		assert.equal(await page.locator("text=이 지원서 삭제").isVisible(), true);
		await page.screenshot({ path: `${SHOTS}/02-application-desktop.png`, fullPage: true });
		await context.close();
		const mobile = await as("H", { width: 360, height: 780 });
		await openApp(mobile.page, refs.new_manager);
		await mobile.page.screenshot({ path: `${SHOTS}/03-application-mobile.png`, fullPage: true });
		await mobile.context.close();
	}
	ok("president: all tabs; an application shows general, academic, contact and returning opinions; delete offered");

	// ── PR manager: every answer, returning opinions included, kept apart (2026-12-22);
	//    no changes, also by direct API calls ───
	{
		const { context, page } = await as("PR");
		assert.equal(await page.locator("#ra-tab-edit").isVisible(), false);
		assert.equal(await page.locator("#ra-status-save").isVisible(), false);
		assert.equal(await page.locator("#ra-w-player").isDisabled(), true);
		for (const form of Object.keys(refs)) {
			const text = await openApp(page, refs[form]);
			assert.ok(text.includes("테스트지원"), "general answers shown");
			for (const s of [SECRET.email, SECRET.kakao, SECRET.major]) assert.ok(text.includes(s), `PR sees ${s} (${form})`);
			assert.equal(text.includes(SECRET.opinion), form === "returning_player", `PR sees the returning opinion only on a returning form (${form})`);
			if (form === "returning_player") assert.match(await page.locator(".ra-opinions").innerText(), /KICKS 운영진 전용 · 선발과 평가에 쓰지 않습니다[\s\S]*Secret opinion text\./, "kept apart, marked as not used");
			if (form === "returning_player") assert.ok(!(await page.locator(".ra-opinions").innerText()).includes("Executive Board"), "no board-only label any more");
			assert.equal(await page.locator("text=이 지원서 삭제").count(), 0);
		}
		const id = sql(`SELECT submission_id FROM submissions WHERE reference = '${refs.new_player}'`)[0].submission_id;
		const body = await page.evaluate(async (i) => (await fetch(`/api/recruit/admin/application?season=SP27&id=${i}`)).text(), id);
		const rid = sql(`SELECT submission_id FROM submissions WHERE reference = '${refs.returning_player}'`)[0].submission_id;
		const rbody = await page.evaluate(async (i) => (await fetch(`/api/recruit/admin/application?season=SP27&id=${i}`)).text(), rid);
		assert.ok(rbody.includes(SECRET.email), "the raw answer carries the contacts");
		assert.ok(rbody.includes(SECRET.opinion) && !body.includes(SECRET.opinion), "the raw answer carries the opinion only for the returning form");
		const rev = sql("SELECT rev FROM recruitment_settings")[0].rev;
		assert.equal(await direct(page, "status", { season: SEASON, rev, paused: true }), 403);
		assert.equal(await direct(page, "form?season=SP27&form=new_player"), 403);
		assert.equal(await direct(page, "delete", { season: SEASON, id }), 403);
		assert.equal(sql("SELECT paused FROM recruitment_settings")[0].paused, 0);
		assert.equal(count("submissions"), 3);
		await page.screenshot({ path: `${SHOTS}/04-pr-application.png`, fullPage: true });
		await context.close();
	}
	ok("PR manager: answers, contacts, academic details and returning opinions (kept apart), in the page and the raw API answer; switch, form and delete refused (403) even by direct calls");

	// ── Club manager with a contact task: the task adds nothing now; like every manager,
	//    contacts and academic details of every application ─
	{
		const { context, page } = await as("CT");
		for (const ref of [refs.new_manager, refs.new_player]) {
			const text = await openApp(page, ref);
			assert.ok(text.includes(SECRET.email) && text.includes(SECRET.kakao) && text.includes(SECRET.major), "contacts and academic details");
		}
		await context.close();
	}
	ok("Club manager: contacts and academic details of every application, task or not");

	// ── People who may not open the page ───────────────────────────────────────────
	for (const [code, text] of [["MEMBER", /권한이 없습니다/], ["OLD", /권한이 없습니다/], ["NONE", /로그인이 필요합니다/]]) {
		const { context, page } = await as(code);
		assert.equal(await page.locator("#ra-body").isVisible(), false);
		assert.match(await page.locator("#ra-error").innerText(), text);
		await context.close();
	}
	ok("a plain member, an inactive vice president and a signed-out visitor see only a refusal");

	// ── Switches: saved, and a second screen's old state is refused ────────────────
	{
		const a = await as("H"), b = await as("H");
		await a.page.selectOption("#ra-w-player", "closed");
		await a.page.click("#ra-status-save");
		await a.page.waitForSelector("#ra-status-msg:text('저장했습니다.')");
		await b.page.check("#ra-paused");
		await b.page.click("#ra-status-save");
		await b.page.waitForSelector("#ra-status-msg:text-matches('다른 곳에서 먼저')");
		assert.equal(await b.page.locator("#ra-w-player").inputValue(), "closed", "the newer state is shown");
		assert.equal(await b.page.locator("#ra-paused").isChecked(), false);
		assert.deepEqual(sql("SELECT paused FROM recruitment_settings").map((r) => r.paused), [0]);
		assert.equal(sql("SELECT status FROM recruitment_windows WHERE track = 'player'")[0].status, "closed");
		await a.context.close();
		await b.context.close();
	}
	ok("switches: the president's change saved; the president's second screen from before was refused and redrawn, nothing overwritten");
	// ── The two player forms have a switch each ───────────────────────────────────
	{
		const { context, page } = await as("H");
		assert.deepEqual(await page.locator("#ra-status .ra-field label").allInnerTexts(), ["신규 선수", "기존 선수", "PR 매니저", "Club 매니저", "Match 매니저", "Open Field"]);
		const set = async (values) => {
			for (const [track, v] of Object.entries(values)) await page.selectOption(`#ra-w-${track}`, v);
			await page.click("#ra-status-save");
			await page.waitForSelector("#ra-status-msg:text('저장했습니다.')");
		};
		await set({ player: "scheduled", returning_player: "open", pr: "scheduled", club: "scheduled", match: "scheduled" });
		assert.deepEqual(Object.fromEntries(sql("SELECT track, status FROM recruitment_windows").map((r) => [r.track, r.status])), { player: "scheduled", returning_player: "open", pr: "scheduled", club: "scheduled", match: "scheduled" });
		const forms = await page.locator("#ra-status .ra-forms li").allInnerTexts();
		assert.deepEqual(forms.map((t) => [t.includes("기존 선수"), t.includes("편집 불가")]).filter(([r, locked]) => r !== locked), [], "only the returning player form is locked for editing");
		for (const [w, width] of [["pc", 1280], ["phone", 375]]) { await page.setViewportSize({ width, height: 800 }); await page.screenshot({ path: `${SHOTS}/switches-${w}.png` }); }
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll at 375");
		await context.close();
		sql(`UPDATE recruitment_windows SET status = CASE track WHEN 'player' THEN 'closed' ELSE 'open' END; UPDATE recruitment_settings SET rev = rev + 1`);
	}
	{
		// A semester with no row for that switch: shown as not ready, and everything else still saves.
		sql("DELETE FROM recruitment_windows WHERE track = 'returning_player'");
		const { context, page } = await as("H");
		assert.equal(await page.locator("#ra-w-returning_player").isDisabled(), true);
		assert.equal(await page.locator("#ra-w-returning_player option:checked").innerText(), "준비되지 않음");
		await page.check("#ra-paused");
		await page.click("#ra-status-save");
		await page.waitForSelector("#ra-status-msg:text('저장했습니다.')");
		assert.equal(sql("SELECT paused FROM recruitment_settings")[0].paused, 1);
		await context.close();
		sql(`INSERT INTO recruitment_windows SELECT season, 'returning_player', 'open' FROM recruitment_settings; UPDATE recruitment_settings SET paused = 0, rev = rev + 1`);
	}
	ok("기존 선수 opened by itself: 신규 선수 and the managers stay 예정, and only its form is locked");
	{
		const { context, page } = await as("V");
		assert.equal(await page.locator("#ra-status-save").isVisible(), false, "the vice president changes no switch now");
		const rev = sql("SELECT rev FROM recruitment_settings")[0].rev;
		assert.equal(await direct(page, "status", { season: SEASON, rev, paused: true }), 403);
		await context.close();
	}
	ok("vice president: switches only the president's (refused even by a direct call)");

	// ── Form edit: locked while open; closed → new version; applicants see it ─────
	{
		const { context, page } = await as("H");
		await tab(page, "edit");
		await page.selectOption("#ra-edit-form", "new_manager");
		await page.waitForSelector("#ra-edit-info:text-matches('수정할 수 없습니다')");
		assert.equal(await page.locator("#ra-publish").isDisabled(), true, "manager form is open: no publishing");
		await page.selectOption("#ra-edit-form", "new_player");
		await page.waitForSelector("#ra-edit-info:text-matches('현재 버전 1')");
		// A change the policy locks: the server refuses it and the page lists why.
		const json = JSON.parse(await page.locator("#ra-json").inputValue());
		json.questions.find((q) => q.id === "email").access = "general";
		await page.click(".ra-json summary");
		await page.fill("#ra-json", JSON.stringify(json));
		await page.click("#ra-json-apply");
		await page.click("#ra-publish");
		await page.waitForSelector("#ra-edit-errors li");
		assert.equal(count("form_versions", "form_code = 'new_player'"), 1);
		// A wording change: published as version 2.
		await page.selectOption("#ra-edit-form", "new_manager");
		await Promise.all([page.waitForResponse((r) => r.url().includes("form=new_player")), page.selectOption("#ra-edit-form", "new_player")]);
		await page.waitForSelector("#ra-edit-info:text-matches('현재 버전 1')");
		const motivation = page.locator(`input[aria-label="${json.questions.findIndex((q) => q.id === "motivation") + 1}번 한국어 문구"]`);
		await motivation.fill("KICKS에 지원하는 이유 (수정한 시험 문구)");
		await page.screenshot({ path: `${SHOTS}/05-editor.png`, fullPage: true });
		await page.click("#ra-publish");
		await page.waitForSelector("#ra-edit-msg:text-matches('버전 2으로 게시')");
		assert.equal(count("form_versions", "form_code = 'new_player'"), 2);
		assert.equal(sql("SELECT version FROM form_active WHERE form_code = 'new_player'")[0].version, 2);
		const old = await openApp(page, refs.new_player);
		assert.match(old, /양식 버전 1/);
		assert.ok(!old.includes("수정한 시험 문구"), "an older application keeps its own version's wording");
		await Promise.all([page.waitForResponse((r) => r.url().includes("/api/recruit/admin/status?")), tab(page, "status")]);
		await page.waitForTimeout(100);
		await page.selectOption("#ra-w-player", "open");
		await page.click("#ra-status-save");
		await page.waitForSelector("#ra-status-msg:text('저장했습니다.')");
		const applicant = await context.newPage();
		await applicant.goto(`${BASE}/apply-preview/new-player/`);
		await applicant.waitForSelector('[data-application][data-mode="server"] [data-form]:not([hidden])');
		assert.ok((await applicant.locator("[data-application]").textContent()).includes("수정한 시험 문구"), "the applicant page draws version 2 (a later step, so text not visible yet)");
		await context.close();
	}
	ok("form edit: refused while open; a locked change listed and not saved; closed → version 2 published; old application keeps version 1; reopened form shows version 2");

	// ── Delete: confirm once; everything tied to it goes ───────────────────────────
	{
		const { context, page } = await as("H");
		const id = sql(`SELECT submission_id FROM submissions WHERE reference = '${refs.new_manager}'`)[0].submission_id;
		await openApp(page, refs.new_manager);
		await page.click("text=이 지원서 삭제");
		await page.screenshot({ path: `${SHOTS}/06-delete-confirm.png`, fullPage: true });
		await page.click(".ra-confirm button.ra-danger");
		await page.waitForSelector(`#ra-apps-msg:text-matches('${refs.new_manager} 지원서를 삭제했습니다')`);
		assert.equal(await page.locator(".ra-row").count(), 2);
		assert.equal(count("submissions", `submission_id = '${id}'`), 0);
		assert.equal(count("selection_tracks", `submission_id = '${id}'`), 0);
		assert.equal(count("email_outbox", `submission_id = '${id}'`), 0);
		assert.deepEqual(sql("SELECT * FROM application_deletions"), [{ submission_id: id }]);
		await context.close();
	}
	ok("delete: one confirm; the application, its tracks, pending receipt e-mail gone; the ledger holds the id only");

	// ── Storage, network, console ──────────────────────────────────────────────────
	{
		const { context, page } = await as("H");
		const stored = await page.evaluate(() => ({ local: Object.keys(localStorage).filter((k) => k !== "kicks-lang"), session: Object.keys(sessionStorage), url: location.href }));
		assert.deepEqual(stored, { local: [], session: [], url: ADMIN });
		await context.close();
	}
	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	const leaked = consoleLines.filter((l) => Object.values(SECRET).some((s) => l.includes(s)));
	assert.deepEqual(leaked, [], "no answer in the console");
	// The site-wide visit counter (BaseLayout) has no /api/visits on the local Worker; nothing else may fail.
	assert.deepEqual([...new Set(failed)].filter((f) => f !== `404 ${BASE}/api/visits`), [], `failed loads: ${failed.join(", ")}`);
	const errors = consoleLines.filter((l) => !/Failed to load resource: the server responded with a status of 4\d\d/.test(l));
	assert.deepEqual(errors, [], `console: ${errors.join(" | ")}`);
	ok("nothing in storage or the URL; no request outside 127.0.0.1; no answer and no script error in the console; no failed load but the admin API's expected refusals and the local /api/visits");
} finally {
	await browser?.close();
	stopAll();
	await new Promise((r) => setTimeout(r, 1500));
	fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
}
console.log(`${results.length} checks passed (local D1 only; the local state was wiped). Screenshots: ${SHOTS}`);
