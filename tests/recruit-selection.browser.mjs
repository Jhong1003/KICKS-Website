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
	await updateRecruitment(db, SEASON, { windows: { player: "open", pr: "open", club: "open", match: "open" } });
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

	// ── President names an evaluator ───────────────────────────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		assert.match(await evalText(page), /평가자: 없음/);
		await page.selectOption('select[aria-label="평가자"]', id("EV"));
		await page.click('#ra-eval-box button:text("평가자 지정")');
		await waitMsg(page, "ra-eval-box", "평가자를 지정했습니다");
		assert.match(await evalText(page), /평가자: Test EV/);
		assert.equal(count("assignments", `kind = 'evaluator' AND scope = 'app:${ids.new_player}' AND revoked_at IS NULL`), 1);
		await context.close();
	}
	ok("president names an evaluator for one application");

	// ── An assignment the server didn't apply is never shown as done ─────────────
	// (the person left the staff between the check and the write: the server answers
	// ok with result "no_change"; that answer is stood in for here.)
	{
		const { context, page } = await as("H");
		const noChange = (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, status: "no_change", result: "no_change" }) });
		await openApp(page, refs.new_player);
		const before = count("assignments", "revoked_at IS NULL");
		await page.route("**/api/recruit/admin/evaluator", noChange);
		await page.selectOption('select[aria-label="평가자"]', id("MD"));
		await page.click('#ra-eval-box button:text("평가자 지정")');
		await waitMsg(page, "ra-eval-box", "지정되지 않았습니다");
		assert.ok(!(await evalText(page)).includes("평가자를 지정했습니다"));
		assert.equal(count("assignments", "revoked_at IS NULL"), before);
		await page.reload();
		await page.waitForSelector("#ra-leads .ra-lead");
		const leadsBefore = count("selection_leads", "revoked_at IS NULL");
		await page.route("**/api/recruit/admin/lead", noChange);
		const prRow = page.locator(".ra-lead").filter({ hasText: "PR 매니저" });
		await prRow.locator("select").selectOption(id("V"));
		await prRow.locator("button:text('지정')").click();
		await waitMsg(page, "ra-leads-msg", "지정되지 않았습니다");
		assert.ok(!(await page.locator("#ra-leads-msg").innerText()).includes("지정했습니다"));
		assert.equal(count("selection_leads", "revoked_at IS NULL"), leadsBefore);
		await context.close();
	}
	ok("an evaluator or lead assignment the server didn't apply says so, not 'done'");

	// ── The evaluator: own forms only, N/A, draft, submit, then locked ─────────────
	{
		const { context, page } = await as("EV");
		await page.click('[data-tab="apps"]');
		await page.waitForSelector(`.ra-row:has-text("${refs.new_player}")`);
		assert.match(await page.locator(`.ra-row:has-text("${refs.new_player}")`).innerText(), /내 평가 대상/);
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
		assert.match(await evalText(page), /제출됨/);
		assert.equal(await page.locator(".ra-eval-mine").filter({ hasText: "선수 면접" }).count(), 0, "no form after submitting");
		assert.equal(await page.locator(".ra-eval-mine").filter({ hasText: "Open Field" }).count(), 1, "the other kind can still be written");
		assert.equal(await direct(page, "evaluation", { season: SEASON, id: ids.new_player, track: "player", kind: "player_interview", scores: {}, rev: 2 }), 409);
		assert.equal(await direct(page, "evaluations?season=SP27&id=" + ids.new_manager), 403, "not assigned to this one");
		assert.ok(!(await selText(page)).includes("제안"), "an evaluator doesn't see proposals");
		await page.screenshot({ path: `${SHOTS}/02-evaluator-submitted.png`, fullPage: true });
		await context.close();
	}
	ok("evaluator: own forms only; N/A kept; draft then submit; afterwards locked (409), other applications refused");

	// ── A manager without a task sees no evaluation or selection ───────────────────
	{
		const { context, page } = await as("PR");
		await openApp(page, refs.new_player);
		assert.equal(await evalText(page), "");
		assert.equal(await selText(page), "");
		assert.doesNotMatch(await page.locator("#ra-detail").innerText(), /^null$/m, "no stray text for sections this person doesn't get");
		assert.equal(await direct(page, `evaluations?season=SP27&id=${ids.new_player}`), 403);
		assert.equal(await direct(page, "selection", { season: SEASON, id: ids.new_player, track: "player", kind: "proposal", value: "accept", seen: 0 }), 403);
		assert.equal(await direct(page, "evaluator", { season: SEASON, id: ids.new_player, memberId: id("PR"), on: true }), 403);
		await context.close();
	}
	ok("PR manager without a task: no evaluation or selection section; direct API calls refused");

	// ── Vice president: correct with a reason, finalize ────────────────────────────
	{
		const { context, page } = await as("V");
		await openApp(page, refs.new_player);
		assert.match(await evalText(page), /Test EV · 제출됨/);
		assert.doesNotMatch((await page.locator("#ra-eval-box .ra-eval").allInnerTexts()).join("\n"), /합계|총점|평균|순위/, "item by item only");
		const card = page.locator(".ra-eval").filter({ hasText: "Test EV · 제출됨" });
		await card.locator("text=예외 정정").click();
		await card.locator('.ra-fix [data-item="PI02"] input[value="5"]').check();
		await card.locator('.ra-fix button:text("정정 저장")').click();
		await waitMsg(page, "ra-eval-box", "정정 사유를 적어 주세요");
		await card.locator('input[aria-label="정정 사유"]').fill("PI02 입력 오류 (가상)");
		await card.locator('.ra-fix button:text("정정 저장")').click();
		await waitMsg(page, "ra-eval-box", "정정했습니다");
		assert.equal(count("evaluation_corrections"), 1);
		assert.equal(JSON.parse(sql("SELECT before_json FROM evaluation_corrections")[0].before_json).scores.PI02.score, 3, "the value before is kept");
		await page.locator(".ra-eval").filter({ hasText: "Test EV · 제출됨" }).locator("text=평가 확정").click();
		await waitMsg(page, "ra-eval-box", "평가를 확정했습니다");
		assert.equal(sql("SELECT state FROM evaluations WHERE kind = 'player_interview'")[0].state, "finalized");
		await page.screenshot({ path: `${SHOTS}/03-vice-president-corrected.png`, fullPage: true });
		await context.close();
	}
	ok("vice president: a correction needs a reason and keeps the values before; finalize");

	// ── Lead proposes; president decides; the answer after a final accept ──────────
	{
		const md = await as("MD");
		await openApp(md.page, refs.new_player);
		assert.equal(await md.page.locator('[data-sel="player:final:accept"]').count(), 0, "a lead doesn't finalize");
		await md.page.click('[data-sel="player:proposal:accept"]');
		await waitMsg(md.page, "ra-sel-box", "기록했습니다");
		assert.match(await selText(md.page), /제안: Test MD 합격/);
		await md.context.close();

		const h = await as("H");
		await openApp(h.page, refs.new_player);
		assert.equal(await h.page.locator('[data-sel="player:response:accepted"]').count(), 0, "no answer before a final accept");
		await h.page.click('[data-sel="player:final:accept"]');
		await waitMsg(h.page, "ra-sel-box", "기록했습니다");
		await h.page.click('[data-sel="player:response:accepted"]');
		await waitMsg(h.page, "ra-sel-box", "응답: 수락");
		assert.deepEqual(sql("SELECT kind, value FROM selection_records ORDER BY record_id").map((r) => `${r.kind}:${r.value}`), ["proposal:accept", "final:accept", "response:accepted"]);
		assert.equal(count("members", "display_name NOT LIKE 'Test %'"), 0, "accepting registers nobody");
		await h.page.screenshot({ path: `${SHOTS}/04-selection.png`, fullPage: true });
		await h.context.close();
	}
	ok("selection: the track's lead proposes, the president finalizes, the answer only after a final accept; no member registered");

	// ── Two screens deciding at once: the older one is refused ─────────────────────
	{
		const a = await as("H"), b = await as("H");
		await openApp(a.page, refs.new_manager);
		await openApp(b.page, refs.new_manager);
		await a.page.click('[data-sel="club:final:waitlist"]');
		await waitMsg(a.page, "ra-sel-box", "기록했습니다");
		await b.page.click('[data-sel="club:final:reject"]');
		await waitMsg(b.page, "ra-sel-box", "다른 곳에서 먼저");
		assert.match(await selText(b.page), /최종: 대기/, "the newer state is shown");
		assert.deepEqual(sql(`SELECT value FROM selection_records WHERE submission_id = '${ids.new_manager}'`).map((r) => r.value), ["waitlist"]);
		await a.context.close();
		await b.context.close();
	}
	ok("two screens at once: the older decision is refused and the newer state drawn");

	// ── Club contact person: answers and contact records for Club only ─────────────
	{
		const h = await as("H");
		await openApp(h.page, refs.new_manager);
		await h.page.click('[data-sel="club:final:accept"]');
		await waitMsg(h.page, "ra-sel-box", "최종: 합격");
		await h.context.close();
		const { context, page } = await as("CT");
		await openApp(page, refs.new_manager);
		assert.doesNotMatch(await selText(page), /제안/);
		await page.click('[data-sel="club:response:no_response"]');
		await waitMsg(page, "ra-sel-box", "응답: 미응답");
		await page.selectOption('select[aria-label="연락 유형"]', "result");
		await page.selectOption('select[aria-label="연락 상태"]', "confirmed");
		await page.click('button:text("연락 기록")');
		await waitMsg(page, "ra-sel-box", "연락 기록을 남겼습니다");
		assert.match(await selText(page), /Test CT · 결과 · 확인됨/);
		await openApp(page, refs.new_player);
		assert.equal(await selText(page), "", "a player application is outside the Club task");
		await context.close();
	}
	ok("Club contact person: records the Club answer and a contact (no text); nothing on a player application");

	// ── Leads on the status tab; returning players' opinions kept apart ────────────
	{
		const { context, page } = await as("H");
		await page.waitForSelector("#ra-leads .ra-lead");
		assert.match(await page.locator("#ra-leads").innerText(), /선수\s*Test MD/);
		const prRow = page.locator(".ra-lead").filter({ hasText: "PR 매니저" });
		await prRow.locator("select").selectOption(id("V"));
		await prRow.locator("button:text('지정')").click();
		await waitMsg(page, "ra-leads-msg", "담당 보드를 지정했습니다");
		assert.equal(count("selection_leads", `track = 'pr' AND member_id = '${id("V")}' AND revoked_at IS NULL`), 1);
		await page.locator(".ra-lead").filter({ hasText: "PR 매니저" }).locator("button:text('Test V 해제')").click();
		await waitMsg(page, "ra-leads-msg", "담당 보드를 해제했습니다");
		assert.equal(count("selection_leads", "track = 'pr' AND revoked_at IS NULL"), 0);
		await page.screenshot({ path: `${SHOTS}/05-leads.png`, fullPage: true });
		await openApp(page, refs.returning_player);
		assert.match(await page.locator(".ra-opinions").innerText(), /선발과 평가에 쓰지 않습니다[\s\S]*Secret opinion text\./);
		assert.ok(!(await evalText(page)).includes(SECRET.opinion) && !(await selText(page)).includes(SECRET.opinion));
		await context.close();
	}
	ok("status tab: the president names and removes a track lead; returning players' opinions shown apart and never in evaluation or selection");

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
