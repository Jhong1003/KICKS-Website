// Recruitment Admin-2 end to end on this computer: evaluations, selection and contact
// records on the recruiting admin page (astro dev on 127.0.0.1:4321) opened through the
// local recruitment Worker (wrangler dev on 127.0.0.1:8798) against wrangler's local D1,
// in Chrome via Playwright. Made-up people (<code>@example.test) and applicants only;
// sign-in is the local Worker's stand-in (cookie kicks-local-as).
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/recruit-selection.browser.mjs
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
const SHOTS = "/tmp/recruit-selection-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const portFree = (port) => new Promise((r) => { const s = net.createServer().once("error", () => r(false)).listen(port, "127.0.0.1", () => s.close(() => r(true))); });
for (const p of [4321, 8798]) if (!(await portFree(p))) { console.error(`port ${p} is in use (stop the other server first)`); process.exit(1); }

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);
const count = (table, where = "1") => sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;

const SECRET = { email: "secret.applicant@example.com", major: "Secret Major", opinion: "Secret opinion text." };
const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: SECRET.email, kakao_id: "kakao_secret_1",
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
const PEOPLE = { H: ["H"], V: ["V"], MD: ["MD"], PR: ["PR"], EV: ["MM"], CT: ["CL"], MEMBER: [] };
const id = (code) => `M_TEST${code.padEnd(12, "0")}`;
const refs = {}, ids = {};

// ── Local database ─────────────────────────────────────────────────────────────────
fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
{
	const { getPlatformProxy } = await import("wrangler");
	const { seedRecruitment } = await import("../src/lib/application/definition.js");
	const { updateRecruitment, submitApplication } = await import("../src/lib/application/submit.js");
	const { createMember, grantRole, assign } = await import("../src/lib/members/writes.js");
	const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${RECRUIT_TARGET.persist}/v3` } });
	const db = proxy.env.MEMBERS_DB;
	await seedRecruitment(db, SEASON);
	await updateRecruitment(db, SEASON, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	const run = (pairs) => db.batch(pairs.map(([s, p]) => db.prepare(s).bind(...p)));
	const at = new Date().toISOString();
	let n = 0;
	for (const [code, roles] of Object.entries(PEOPLE)) {
		await run(createMember({ memberId: id(code), displayName: `Test ${code}`, email: `${code.toLowerCase()}@example.test`, season: SEASON, by: "setup", at, writeId: `t${++n}` }));
		for (const role of roles) await run(grantRole({ memberId: id(code), season: SEASON, role, by: "setup", at, writeId: `t${++n}` }));
		if (code === "CT") await run(assign({ memberId: id(code), season: SEASON, kind: "contact", scope: "club", by: "setup", at, writeId: `t${++n}` }));
	}
	for (const track of ["player", "club"]) await db.prepare("INSERT INTO selection_leads (member_id, season, track, assigned_at, assigned_by) VALUES (?1, ?2, ?3, ?4, 'setup')").bind(id("MD"), SEASON, track, at).run();
	let k = 0;
	for (const form of Object.keys(SAMPLE)) {
		const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(SEASON).first()).rev;
		const r = await submitApplication(db, { idempotencyKey: `browser-sel-key-${String(++k).padStart(10, "0")}`, season: SEASON, form, version: 1, rev, answers: SAMPLE[form], turnstileToken: "pass" },
			{ verifyTurnstile: async () => ({ ok: true }) });
		assert.equal(r.status, 200, JSON.stringify(r.body));
		refs[form] = r.body.reference;
		ids[form] = (await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(r.body.reference).first()).submission_id;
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
	page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") consoleLines.push(`${code}: ${m.text()}`); });
	page.on("pageerror", (e) => consoleLines.push(`${code}: ${e.message}`));
	page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/api/recruit/admin/")) failed.push(`${r.status()} ${r.url()}`); });
	await page.goto(ADMIN);
	await page.waitForFunction(() => !document.getElementById("ra-body").hidden || !document.getElementById("ra-error").hidden);
	return { context, page };
}
async function openApp(page, reference) {
	await page.click('[data-tab="apps"]');
	await page.waitForSelector(".ra-row");
	await Promise.all([
		page.waitForResponse((r) => r.url().includes("/api/recruit/admin/selection?")),
		page.waitForResponse((r) => r.url().includes("/api/recruit/admin/evaluations?")),
		page.click(`.ra-row:has-text("${reference}")`),
	]);
	await page.waitForTimeout(150);
}
const evalText = (page) => page.locator("#ra-eval-box").innerText();
const selText = (page) => page.locator("#ra-sel-box").innerText();
const direct = (page, path, body) => page.evaluate(async ([p, b]) => (await fetch(`/api/recruit/admin/${p}`, b === null ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Recruit-Admin": "1" }, body: JSON.stringify(b) })).status, [path, body ?? null]);
const waitMsg = (page, box, text) => page.waitForFunction(([b, t]) => document.getElementById(b)?.innerText.includes(t), [box, text]);

try {
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"] });

	// ── The president names themself as evaluator; nobody else can be named ───────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		assert.match(await evalText(page), /평가자: 없음/);
		const options = await page.locator('select[aria-label="평가자"] option').allInnerTexts();
		assert.equal(options.length, 1, "only the president is offered");
		assert.match(options[0], /Test H/);
		assert.equal(await direct(page, "evaluator", { season: SEASON, id: ids.new_player, memberId: id("EV"), on: true }), 422, "a manager can't be named");
		assert.equal(await direct(page, "evaluator", { season: SEASON, id: ids.new_player, memberId: id("V"), on: true }), 422, "nor the vice president");
		await page.selectOption('select[aria-label="평가자"]', id("H"));
		await page.click('#ra-eval-box button:text("평가자 지정")');
		await waitMsg(page, "ra-eval-box", "평가자를 지정했습니다");
		assert.match(await evalText(page), /평가자: Test H/);
		assert.equal(count("assignments", `kind = 'evaluator' AND scope = 'app:${ids.new_player}' AND revoked_at IS NULL`), 1);
		assert.equal(await page.locator("#ra-leads").innerText(), "", "no track-lead section");
		await context.close();
	}
	ok("president names themself as evaluator; nobody else can be named; no track-lead section");

	// ── An assignment the server didn't apply is never shown as done ─────────────
	{
		const { context, page } = await as("H");
		const noChange = (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, status: "no_change", result: "no_change" }) });
		await openApp(page, refs.new_manager);
		const before = count("assignments", "revoked_at IS NULL");
		await page.route("**/api/recruit/admin/evaluator", noChange);
		await page.selectOption('select[aria-label="평가자"]', id("H"));
		await page.click('#ra-eval-box button:text("평가자 지정")');
		await waitMsg(page, "ra-eval-box", "지정되지 않았습니다");
		assert.ok(!(await evalText(page)).includes("평가자를 지정했습니다"));
		assert.equal(count("assignments", "revoked_at IS NULL"), before);
		await context.close();
	}
	ok("an evaluator assignment the server didn't apply says so, not 'done'");

	// ── The president evaluates: N/A, draft, submit, then locked ───────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		const form = page.locator(".ra-eval-mine").filter({ hasText: "선수 면접" });
		await form.locator('[data-item="PI01"] input[value="na"]').check();
		for (const [i, item] of ["PI02", "PI03", "PI04", "PI05", "PI06"].entries()) {
			await form.locator(`[data-item="${item}"] input[value="${3 + (i % 2)}"]`).check();
			await form.locator(`[data-item="${item}"] textarea`).fill(`${item} 관찰 근거 (가상)`);
		}
		await form.locator('textarea[aria-label="종합 의견"]').fill("종합 의견 (가상)");
		await page.screenshot({ path: `${SHOTS}/01-evaluator-form.png`, fullPage: true });
		await form.locator("text=임시 저장").click();
		await waitMsg(page, "ra-eval-box", "임시 저장했습니다");
		assert.equal(sql("SELECT state FROM evaluations")[0].state, "draft");
		await page.locator(".ra-eval-mine").filter({ hasText: "선수 면접" }).locator("button:text('제출')").click();
		await waitMsg(page, "ra-eval-box", "평가를 제출했습니다");
		assert.equal(sql("SELECT state FROM evaluations WHERE kind = 'player_interview'")[0].state, "submitted");
		assert.deepEqual(sql("SELECT score, na FROM evaluation_scores WHERE item = 'PI01'")[0], { score: null, na: 1 });
		assert.equal(await direct(page, "evaluation", { season: SEASON, id: ids.new_player, track: "player", kind: "player_interview", scores: {}, rev: 2 }), 409);
		await page.screenshot({ path: `${SHOTS}/02-evaluator-submitted.png`, fullPage: true });
		await context.close();
	}
	ok("president evaluates: N/A kept; draft then submit; afterwards locked (409)");

	// ── Everyone else: an old evaluator task, the vice president, a manager — no
	//    evaluation or selection section, and refused by direct calls ────────────────
	for (const who of ["EV", "V", "MD", "PR", "CT"]) {
		const { context, page } = await as(who);
		await openApp(page, refs.new_player);
		assert.equal(await evalText(page), "", `${who}: no evaluation section`);
		assert.equal(await selText(page), "", `${who}: no selection section`);
		assert.doesNotMatch(await page.locator("#ra-detail").innerText(), /^null$/m);
		assert.equal(await direct(page, `evaluations?season=SP27&id=${ids.new_player}`), 403);
		assert.equal(await direct(page, "evaluation", { season: SEASON, id: ids.new_player, track: "player", kind: "open_field", scores: {}, rev: null }), 403);
		for (const kind of ["proposal", "final", "response"]) assert.equal(await direct(page, "selection", { season: SEASON, id: ids.new_player, track: "player", kind, value: kind === "response" ? "accepted" : "accept", seen: 0 }), 403, `${who} ${kind}`);
		assert.equal(await direct(page, "contact", { season: SEASON, id: ids.new_player, kind: "result", status: "confirmed" }), 403);
		assert.equal(await direct(page, "evaluator", { season: SEASON, id: ids.new_player, memberId: id(who === "CT" ? "PR" : who), on: true }), 403);
		await context.close();
	}
	assert.equal(count("evaluations"), 1, "nothing written by anyone else");
	ok("an evaluator task, the vice president, the match lead and managers: no evaluation or selection, refused by direct calls");

	// ── The president corrects with a reason and finalizes ─────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		assert.match(await evalText(page), /Test H · 제출됨/);
		assert.doesNotMatch((await page.locator("#ra-eval-box .ra-eval").allInnerTexts()).join("\n"), /합계|총점|평균|순위/, "item by item only");
		const card = page.locator(".ra-eval").filter({ hasText: "Test H · 제출됨" });
		await card.locator("text=예외 정정").click();
		await card.locator('.ra-fix [data-item="PI02"] input[value="5"]').check();
		await card.locator('.ra-fix button:text("정정 저장")').click();
		await waitMsg(page, "ra-eval-box", "정정 사유를 적어 주세요");
		await card.locator('input[aria-label="정정 사유"]').fill("PI02 입력 오류 (가상)");
		await card.locator('.ra-fix button:text("정정 저장")').click();
		await waitMsg(page, "ra-eval-box", "정정했습니다");
		assert.equal(count("evaluation_corrections"), 1);
		assert.equal(JSON.parse(sql("SELECT before_json FROM evaluation_corrections")[0].before_json).scores.PI02.score, 3, "the value before is kept");
		await page.locator(".ra-eval").filter({ hasText: "Test H · 제출됨" }).locator("text=평가 확정").click();
		await waitMsg(page, "ra-eval-box", "평가를 확정했습니다");
		assert.equal(sql("SELECT state FROM evaluations WHERE kind = 'player_interview'")[0].state, "finalized");
		await page.screenshot({ path: `${SHOTS}/03-president-corrected.png`, fullPage: true });
		await context.close();
	}
	ok("president: a correction needs a reason and keeps the values before; finalize");

	// ── Selection: one press decides; older proposals and answers stay, unshown ────
	{
		const h = await as("H");
		const track = () => h.page.locator("#ra-sel-box .ra-track").innerText();
		// A proposal and an answer kept from before the screen was cut down to one press.
		assert.equal(await direct(h.page, "selection", { season: SEASON, id: ids.new_player, track: "player", kind: "proposal", value: "waitlist", seen: 0 }), 200);
		await openApp(h.page, refs.new_player);
		assert.match(await track(), /결과: 아직 없음/);
		assert.deepEqual(await h.page.locator("#ra-sel-box .ra-track button").allInnerTexts(), ["합격", "불합격", "대기"], "one row of buttons, nothing else to press");
		await h.page.click('[data-sel="player:final:accept"]');
		await waitMsg(h.page, "ra-sel-box", "기록했습니다");
		assert.match(await track(), /결과: 합격 \(/);
		assert.deepEqual(await h.page.locator("#ra-sel-box .ra-track > .ra-decide button").allInnerTexts(), ["합격", "불합격", "대기"], "nothing more to answer after 합격");
		const seen = sql("SELECT MAX(record_id) AS n FROM selection_records")[0].n;
		assert.equal(await direct(h.page, "selection", { season: SEASON, id: ids.new_player, track: "player", kind: "response", value: "accepted", seen }), 200);
		await openApp(h.page, refs.new_player);
		assert.match(await track(), /결과: 합격 \(/);
		assert.doesNotMatch(await track(), /제안|응답|수락|최종/, "older proposals and answers are not shown");
		assert.deepEqual(sql("SELECT kind, value FROM selection_records ORDER BY record_id").map((r) => `${r.kind}:${r.value}`), ["proposal:waitlist", "final:accept", "response:accepted"], "and are kept");
		assert.equal(count("members", "display_name NOT LIKE 'Test %'"), 0, "accepting registers nobody");
		await h.page.screenshot({ path: `${SHOTS}/04-selection.png`, fullPage: true });
		await h.context.close();
		const phone = await as("H", { width: 375, height: 812 });
		await openApp(phone.page, refs.new_player);
		const tops = await phone.page.locator("#ra-sel-box .ra-track > .ra-decide button").evaluateAll((all) => all.map((b) => Math.round(b.getBoundingClientRect().top)));
		assert.equal(new Set(tops).size, 1, "the three buttons stay on one row on a phone");
		await phone.page.locator("#ra-sel-box").screenshot({ path: `${SHOTS}/05-selection-phone.png` });
		await phone.context.close();
	}
	ok("selection: one press on 합격 decides; older proposals and answers are kept but not shown; no member registered");

	// ── A one-time join link: 합격 → the link → Google → a member, with nothing else to do ──
	{
		const h = await as("H", { width: 375, height: 812 });
		await h.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
		const box = h.page.locator("#ra-sel-box .ra-invite"), live = (form) => count("join_invites", `submission_id = '${ids[form]}' AND used_at IS NULL`);
		assert.equal(live("new_player"), 1, "made by pressing 합격 above");
		// Opened again: the link can't be read back, only made anew or cancelled, each with a second tap.
		await openApp(h.page, refs.new_player);
		await box.getByText("만든 링크가 있습니다").waitFor();
		assert.equal(await box.locator("input").count(), 0);
		await box.getByRole("button", { name: "링크 취소" }).click();
		assert.equal(live("new_player"), 1);
		await box.getByRole("button", { name: "한 번 더 누르면 취소" }).click();
		await box.getByText("링크를 취소했습니다.").waitFor();
		assert.equal(live("new_player"), 0);
		await box.getByRole("button", { name: "가입 링크 만들기" }).click();
		await box.locator('[data-invite="link"]').waitFor();
		const old = await box.locator('[data-invite="link"]').inputValue();
		await box.getByRole("button", { name: "새 링크 만들기" }).click();
		await box.getByRole("button", { name: "한 번 더 누르면 앞의 링크는 못 씁니다" }).click();
		await h.page.waitForFunction((v) => { const i = document.querySelector('[data-invite="link"]'); return i && i.value !== v; }, old);

		// Closed and opened again: the link that was shown is gone from the page.
		await h.page.locator("#ra-detail .ra-x").click();
		assert.equal(await h.page.locator("#ra-detail *").count(), 0);
		await openApp(h.page, refs.new_player);
		await box.getByText("만든 링크가 있습니다").waitFor();
		assert.equal(await box.locator("input").count(), 0);

		await openApp(h.page, refs.returning_player);
		assert.equal(await box.count(), 0, "not decided yet: no link");
		// An answer that comes back after another application was opened never shows in that one's panel.
		let go;
		const held = new Promise((r) => { go = r; });
		await h.page.route("**/api/recruit/admin/selection", async (route) => { await held; await route.continue(); });
		await h.page.click('[data-sel="player:final:waitlist"]');
		await openApp(h.page, refs.new_manager);
		const answered = h.page.waitForResponse((r) => r.url().includes(`/api/recruit/admin/selection?`) && r.url().includes(ids.returning_player));
		go();
		await answered;
		await h.page.waitForTimeout(300);
		assert.match(await h.page.locator("#ra-detail h2").first().innerText(), new RegExp(refs.new_manager));
		assert.equal(await h.page.locator('[data-sel^="player:"], .ra-invite').count(), 0, "the manager's panel stays the manager's");
		await h.page.unroute("**/api/recruit/admin/selection");
		await openApp(h.page, refs.returning_player);
		await h.page.getByText("결과: 대기").waitFor();
		await h.page.click('[data-sel="player:final:accept"]');
		await box.locator('[data-invite="link"]').waitFor();
		const link = await box.locator('[data-invite="link"]').inputValue();
		assert.match(link, /^http:\/\/127\.0\.0\.1:8798\/my\/#join=[0-9a-f]{48}$/);
		await box.getByRole("button", { name: "링크 복사" }).click();
		await box.getByText("복사했습니다.").waitFor();
		assert.equal(await h.page.evaluate(() => navigator.clipboard.readText()), link);
		assert.ok(await h.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits a phone");
		await h.page.locator("#ra-sel-box").screenshot({ path: `${SHOTS}/06-invite-made.png` });

		// The person: a phone of their own, first inside KakaoTalk, then Safari.
		const person = async (ua) => {
			const context = await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR", reducedMotion: "reduce", ...(ua && { userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 ${ua}` }) });
			await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
			await context.route("**/*", (route) => /^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(route.request().url()) ? route.continue() : (outside.push(route.request().url()), route.abort()));
			const page = await context.newPage();
			page.on("pageerror", (e) => consoleLines.push(`my: ${e.message}`));
			page.sent = [];
			page.on("request", (r) => page.sent.push(r.url()));
			return page;
		};
		const shown = (page, name) => page.locator(`[data-state="${name}"]`).waitFor();
		const one = async (page) => {
			assert.equal(await page.locator("[data-state]:visible").count(), 1);
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
		};
		const kakao = await person("KAKAOTALK 10.8.0");
		await kakao.goto(link);
		await shown(kakao, "in_app");
		await one(kakao);
		await kakao.getByRole("button", { name: "가입 링크 복사" }).click();
		await kakao.getByText("복사했어요.").waitFor();
		assert.equal(await kakao.evaluate(() => navigator.clipboard.readText()), link);
		await kakao.locator("#my").screenshot({ path: `${SHOTS}/07-invite-kakao.png` });
		// Chrome can't open kakaotalk:// here (and its own question about it, unseen, holds up the page
		// after that): what the button asks for is read from the page's own call.
		const asked = new Promise((r) => kakao.on("request", (q) => q.url().startsWith("kakaotalk:") && r(q.url())));
		const cdp = await kakao.context().newCDPSession(kakao);
		await cdp.send("Page.enable");
		const wanted = Promise.race([asked, new Promise((r) => cdp.on("Page.frameRequestedNavigation", (e) => r(e.url)))]);
		await kakao.getByRole("button", { name: "브라우저로 열기" }).click();
		assert.equal(await wanted, `kakaotalk://web/openExternal?url=${encodeURIComponent(link)}`, "the link goes along to Safari or Chrome");
		await kakao.context().close();
		const insta = await person("Instagram 300.0");
		await insta.goto(link);
		await shown(insta, "in_app");
		await insta.getByText("가입 링크를 복사해서").waitFor();
		assert.equal(await insta.getByText("kicksuiuc.com/my", { exact: true }).isVisible(), false, "never told to type an address without the link");
		await one(insta);
		await insta.context().close();

		const page = await person();
		await page.goto(link);
		await shown(page, "invite");
		await one(page);
		assert.doesNotMatch(await page.locator("#my").innerText(), /테스트지원|Applicant|secret/i, "nothing of the application is said");
		await page.locator("#my").screenshot({ path: `${SHOTS}/08-invite-page.png` });
		assert.equal(live("returning_player"), 1, "opened by anyone: still unused");
		await page.getByRole("button", { name: "구글 계정으로 가입하기" }).click();
		await page.getByRole("link", { name: "취소", exact: true }).click();
		await page.getByText("로그인을 취소했어요.").waitFor();
		await shown(page, "invite");
		assert.equal(page.url(), link, "cancelled at Google: the link is still here");
		await page.getByRole("button", { name: "구글 계정으로 가입하기" }).click();
		await page.getByRole("link", { name: "new.member@example.test", exact: true }).click();
		await shown(page, "member");
		assert.equal(page.url(), `${BASE}/my/`);
		assert.equal(await page.textContent("[data-name]"), "테스트지원");
		const token = link.split("=")[1];
		assert.deepEqual(page.sent.filter((u) => u.includes(token) && !u.includes("#")), [], "the link is in no address sent to the server");
		assert.equal(count("members", "display_name = '테스트지원'"), 1);
		assert.equal(count("join_requests") + count("join_tickets"), 0);
		// Opened again by the member: just their page. By someone else: it no longer works.
		await page.goto("about:blank");
		await page.goto(link);
		await shown(page, "member");
		assert.equal(page.url(), `${BASE}/my/`);
		const late = await person();
		await late.goto(link);
		await shown(late, "invite");
		await late.getByRole("button", { name: "구글 계정으로 가입하기" }).click();
		await late.getByText("이 가입 링크는 더 이상 쓸 수 없어요.").waitFor();
		await shown(late, "signed_out");
		assert.equal(late.url(), `${BASE}/my/`);
		await one(late);
		await late.locator("#my").screenshot({ path: `${SHOTS}/09-invite-dead.png` });
		// A link pasted into the tab that shows /my/ already.
		await late.evaluate((u) => { location.href = u; }, link);
		await shown(late, "invite");
		await late.context().close();
		await page.context().close();

		await openApp(h.page, refs.returning_player);
		await box.getByText("이 링크로 가입했습니다").waitFor();
		assert.equal(await box.locator("button, input").count(), 0);
		await openApp(h.page, refs.new_player);
		await box.getByText("그사이 같은 이름의 회원이 생겨서").waitFor();
		await h.context.close();
	}
	ok("a join link: made by 합격, copied, kept through KakaoTalk; one Google sign-in makes the member; then it is dead");

	// ── Two screens deciding at once: the older one is refused ─────────────────────
	{
		const a = await as("H"), b = await as("H");
		await openApp(a.page, refs.new_manager);
		await openApp(b.page, refs.new_manager);
		await a.page.click('[data-sel="club:final:waitlist"]');
		await waitMsg(a.page, "ra-sel-box", "기록했습니다");
		await b.page.click('[data-sel="club:final:reject"]');
		await waitMsg(b.page, "ra-sel-box", "다른 곳에서 먼저");
		assert.match(await selText(b.page), /결과: 대기/, "the newer state is shown");
		assert.deepEqual(sql(`SELECT value FROM selection_records WHERE submission_id = '${ids.new_manager}'`).map((r) => r.value), ["waitlist"]);
		await a.context.close();
		await b.context.close();
	}
	ok("two screens at once: the older decision is refused and the newer state drawn");

	// ── Contact records: the president only ────────────────────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_manager);
		await page.click('[data-sel="club:final:accept"]');
		await waitMsg(page, "ra-sel-box", "결과: 합격");
		await page.selectOption('select[aria-label="연락 유형"]', "result");
		await page.selectOption('select[aria-label="연락 상태"]', "confirmed");
		await page.click('button:text("연락 기록")');
		await waitMsg(page, "ra-sel-box", "연락 기록을 남겼습니다");
		assert.match(await selText(page), /Test H · 결과 · 확인됨/);
		await context.close();
		const ct = await as("CT");
		await openApp(ct.page, refs.new_manager);
		assert.equal(await selText(ct.page), "", "a contact task adds nothing now");
		await ct.context.close();
	}
	ok("contacts: the president records a contact (no text); a contact task adds nothing");

	// ── Returning players' opinions kept apart ─────────────────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.returning_player);
		assert.match(await page.locator(".ra-opinions").innerText(), /선발과 평가에 쓰지 않습니다[\s\S]*Secret opinion text\./);
		assert.ok(!(await evalText(page)).includes(SECRET.opinion) && !(await selText(page)).includes(SECRET.opinion));
		await context.close();
	}
	ok("returning players' opinions shown apart and never in evaluation or selection");

	// ── Deleting an application takes its records ──────────────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		await page.click("text=이 지원서 삭제");
		await page.click(".ra-confirm button.ra-danger");
		await page.waitForSelector(`#ra-apps-msg:text-matches('${refs.new_player} 지원서를 삭제했습니다')`);
		for (const t of ["evaluations", "contact_log", "selection_records"]) assert.equal(count(t, `submission_id = '${ids.new_player}'`), 0, t);
		assert.equal(count("evaluation_corrections"), 0);
		assert.equal(count("evaluation_scores"), 0);
		assert.deepEqual(sql("SELECT * FROM application_deletions"), [{ submission_id: ids.new_player }]);
		await context.close();
	}
	ok("deleting an application also removes its evaluations, corrections and selection records; ledger keeps the id only");

	// ── Storage, network, console ──────────────────────────────────────────────────
	assert.deepEqual(outside, [], `no request left 127.0.0.1: ${outside.join(", ")}`);
	assert.deepEqual([...new Set(failed)].filter((f) => f !== `404 ${BASE}/api/visits`), [], `failed loads: ${failed.join(", ")}`);
	const leaked = consoleLines.filter((l) => Object.values(SECRET).some((s) => l.includes(s)) || l.includes("관찰 근거"));
	assert.deepEqual(leaked, [], "no answer or evaluation text in the console");
	const errors = consoleLines.filter((l) => !/Failed to load resource: the server responded with a status of 4\d\d/.test(l));
	assert.deepEqual(errors, [], `console: ${errors.join(" | ")}`);
	ok("no request outside 127.0.0.1; no answer or evaluation text and no script error in the console");
} finally {
	await browser?.close();
	stopAll();
	await new Promise((r) => setTimeout(r, 1500));
	fs.rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
}
console.log(`${results.length} checks passed (local D1 only; the local state was wiped). Screenshots: ${SHOTS}`);
