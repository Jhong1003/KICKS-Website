// Recruitment Admin-3 end to end on this computer: staff intake (exception and backup
// form), answer corrections, duplicate links, withdrawals and the retention date on the
// recruiting admin page (astro dev on 127.0.0.1:4321) opened through the
// local recruitment Worker (wrangler dev on 127.0.0.1:8798) against wrangler's local D1,
// in Chrome via Playwright. Made-up people (<code>@example.test) and applicants only;
// sign-in is the local Worker's stand-in (cookie kicks-local-as).
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/recruit-intake.browser.mjs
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
const SHOTS = "/tmp/recruit-intake-shots";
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
const PEOPLE = { H: ["H"], V: ["V"], MD: ["MD"], PR: ["PR"], IN: ["CL"], WD: ["MM"], MEMBER: [] };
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
		if (code === "IN") await run(assign({ memberId: id(code), season: SEASON, kind: "intake", scope: "player", by: "setup", at, writeId: `t${++n}` }));
		if (code === "WD") await run(assign({ memberId: id(code), season: SEASON, kind: "withdrawal", scope: "player", by: "setup", at, writeId: `t${++n}` }));
	}
	let k = 0;
	for (const form of Object.keys(SAMPLE)) {
		const rev = (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(SEASON).first()).rev;
		const r = await submitApplication(db, { idempotencyKey: `browser-int-key-${String(++k).padStart(10, "0")}`, season: SEASON, form, version: 1, rev, answers: SAMPLE[form], turnstileToken: "pass" },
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
	track(page);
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
		page.locator(".ra-row").filter({ has: page.locator(`.ra-ref:text-is("${reference}")`) }).click(),
	]);
	await settle(page);
}
/**
 * Until the panel's follow-up requests (the evaluator list etc.) have all come back and
 * been drawn: no /api/ request open for 200 ms (a follow-up starts within a tick of the
 * answer before it), then a frame. Some roles see empty boxes, so no DOM condition here.
 * A fixed 150 ms wait was too short now and then on a busy machine.
 */
const inflight = new WeakMap();
function track(page) {
	const n = { count: 0 };
	inflight.set(page, n);
	page.on("request", (r) => { if (r.url().includes("/api/")) n.count++; });
	for (const ev of ["requestfinished", "requestfailed"]) page.on(ev, (r) => { if (r.url().includes("/api/")) n.count--; });
}
async function settle(page) {
	const n = inflight.get(page);
	let quiet = 0;
	for (const until = Date.now() + 10000; quiet < 4 && Date.now() < until;) {
		await page.waitForTimeout(50);
		quiet = n && n.count > 0 ? 0 : quiet + 1;
	}
	if (quiet < 4) throw new Error("the panel's requests did not finish within 10 s");
	await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
}
const detail = (page) => page.locator("#ra-detail").innerText();
const qRow = (page, label) => page.locator("#ra-detail .ra-qa").filter({ has: page.locator(`dt:text-is("${label}")`) });
const direct = (page, path, body) => page.evaluate(async ([p, b]) => (await fetch(`/api/recruit/admin/${p}`, b === null ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Recruit-Admin": "1" }, body: JSON.stringify(b) })).status, [path, body ?? null]);
const waitMsg = (page, box, text) => page.waitForFunction(([b, t]) => document.getElementById(b)?.innerText.includes(t), [box, text]);

try {
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"] });

	// ── Intake tab: who sees it ─────────────────────────────────────────────────────
	for (const [code, shown] of [["H", true], ["V", false], ["IN", false], ["MD", false], ["PR", false], ["WD", false], ["MEMBER", false]]) {
		const { context, page } = await as(code);
		assert.equal(await page.locator("#ra-tab-intake").isVisible(), shown, code);
		await context.close();
	}
	ok("수동 접수 tab only for the president (not the vice-president, not an intake task)");

	// ── Exception entry by the president (player form); an intake task is refused ──
	{
		const task = await as("IN");
		assert.equal(await direct(task.page, "intake", { idempotencyKey: "browser-int-direct-000002", season: SEASON, form: "new_player", version: 1, answers: SAMPLE.new_player, source: "exception", reason: "x", applicantConfirmed: false }), 403, "an intake task enters nothing now");
		await task.context.close();
		const { context, page } = await as("H");
		const settings = JSON.stringify(sql("SELECT * FROM recruitment_settings")) + JSON.stringify(sql("SELECT * FROM recruitment_windows"));
		await page.click('[data-tab="intake"]');
		await page.waitForSelector('#ra-in-questions [data-q="motivation"]');
		await page.fill("#ra-in-reason", "승인된 예외 접수 (가상)");
		await page.click("#ra-in-send");
		await waitMsg(page, "ra-in-msg", "고쳐 주세요");
		assert.match(await page.locator("#ra-in-errors").innerText(), /필수 항목입니다/);
		assert.equal(count("submissions"), 3, "nothing saved with missing answers");
		const q = (qid) => page.locator(`#ra-in-questions [data-q="${qid}"]`);
		await q("korean_name").locator("input[type=text]").fill("수동접수");
		await q("english_name").locator("input").fill("Manual Entry");
		await q("email").locator("input").fill("manual.entry@example.com");
		await q("kakao_id").locator("input").fill("kakao_manual");
		await q("major").locator("input").fill("Made-up Major");
		await q("academic_level").locator("select").selectOption("junior");
		await q("graduation_term").locator("input[type=number]").fill("2028");
		await q("graduation_term").locator("select").selectOption("fall");
		await q("primary_position").locator("select").selectOption("mf");
		await q("soccer_experience").locator("input[value=casual]").check();
		await q("self_rated_skill").locator("select").selectOption("3");
		await q("match_availability").locator("select").selectOption("four");
		await q("open_field_availability").locator("select").selectOption("yes");
		await q("motivation").locator("textarea").fill("Made-up reason.");
		await q("discovery_source").locator("select").selectOption("friends");
		await q("expectations").locator("input[value=friends]").check();
		await page.screenshot({ path: `${SHOTS}/01-intake.png`, fullPage: true });
		await page.click("#ra-in-send");
		await waitMsg(page, "ra-in-msg", "접수했습니다");
		assert.equal(count("submissions"), 4);
		assert.equal(count("intake_records", `source = 'exception' AND entered_by = '${id("H")}' AND confirmed_at IS NULL`), 1);
		assert.equal(count("email_outbox"), 4, "a pending receipt row, nothing sent");
		assert.equal(JSON.stringify(sql("SELECT * FROM recruitment_settings")) + JSON.stringify(sql("SELECT * FROM recruitment_windows")), settings, "recruiting switches unchanged");
		refs.manual = sql("SELECT s.reference FROM submissions s JOIN intake_records i USING (submission_id)")[0].reference;
		ids.manual = sql("SELECT submission_id FROM intake_records")[0].submission_id;
		await context.close();
	}
	ok("president enters a player application: required answers checked, entry recorded, switches untouched; an intake task refused");

	// ── Backup form import by the president, with not-collected questions ───────────
	{
		const vp = await as("V");
		assert.equal(await direct(vp.page, "intake", { idempotencyKey: "browser-int-direct-000003", season: SEASON, form: "new_manager", version: 1, answers: SAMPLE.new_manager, source: "exception", reason: "x", applicantConfirmed: false }), 403, "the vice-president enters nothing now");
		await vp.context.close();
		const { context, page } = await as("H");
		await page.click('[data-tab="intake"]');
		await page.selectOption("#ra-in-source", "backup_form");
		await page.waitForSelector("#ra-in-backup:not([hidden])");
		await page.selectOption("#ra-in-form", "new_manager");
		await page.waitForSelector('#ra-in-questions [data-q="has_camera"]');
		assert.equal(await page.locator('#ra-in-questions [data-q="email"] [data-nc]').count(), 0, "email can't be marked not collected");
		assert.equal(await page.locator('#ra-in-questions [data-q="preferred_teams"] [data-nc]').count(), 0);
		const q = (qid) => page.locator(`#ra-in-questions [data-q="${qid}"]`);
		await q("korean_name").locator("input[type=checkbox]").check();
		await q("english_name").locator("input").fill("Backup Person");
		await q("email").locator("input").fill("backup.person@example.com");
		await q("preferred_teams").locator("input[value=club]").check();
		for (const qid of ["kakao_id", "major", "academic_level", "graduation_term", "discovery_source", "has_camera", "motivation", "activity_availability", "off_match_availability", "desired_activity_type"]) {
			await q(qid).locator("[data-nc]").check();
		}
		await page.fill("#ra-in-reason", "백업 폼 이관 (가상)");
		await page.fill("#ra-in-rid", "2_ABaOnudBrowser01");
		await page.fill("#ra-in-time", "2027-01-12T15:04:00-06:00");
		await page.click("#ra-in-send");
		await waitMsg(page, "ra-in-msg", "접수했습니다");
		const row = sql("SELECT * FROM intake_records WHERE source = 'backup_form'")[0];
		refs.backup = sql("SELECT s.reference FROM submissions s JOIN intake_records i USING (submission_id) WHERE i.source = 'backup_form'")[0].reference;
		assert.equal(row.source_submitted_at, "2027-01-12T15:04:00-06:00");
		assert.equal(row.source_form_label, null, "unknown label left empty");
		assert.equal(JSON.parse(row.not_collected_json).length, 10);
		await page.selectOption("#ra-in-source", "backup_form");
		await q("korean_name").locator("input[type=checkbox]").check();
		await q("english_name").locator("input").fill("Backup Person");
		await q("email").locator("input").fill("backup.person@example.com");
		await q("preferred_teams").locator("input[value=club]").check();
		for (const qid of ["kakao_id", "major", "academic_level", "graduation_term", "discovery_source", "has_camera", "motivation", "activity_availability", "off_match_availability", "desired_activity_type"]) await q(qid).locator("[data-nc]").check();
		await page.fill("#ra-in-reason", "다시 이관 (가상)");
		await page.fill("#ra-in-rid", "2_ABaOnudBrowser01");
		await page.click("#ra-in-send");
		await waitMsg(page, "ra-in-msg", "이미 이관한 백업 응답입니다");
		assert.equal(count("intake_records", "source = 'backup_form'"), 1);
		await page.screenshot({ path: `${SHOTS}/02-backup.png`, fullPage: true });
		await context.close();
	}
	ok("backup import (president only) keeps the response id once, the applicant's own time, and empty not-collected questions");

	// ── Detail: confirmation, duplicate link, correction ────────────────────────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.manual);
		assert.match(await detail(page), /운영진 입력 · 예외 접수[\s\S]*지원자 확인: 아직 없음/);
		await page.click("text=지원자 확인 완료 기록");
		await page.waitForFunction(() => document.getElementById("ra-detail").innerText.includes("지원자 확인: 완료"));
		assert.equal(count("intake_records", "confirmed_at IS NOT NULL"), 1);
		assert.doesNotMatch(await detail(page), /같은 이메일의 같은 유형 지원서/, "different e-mail, no candidate");
		await context.close();
	}
	{
		const { context, page } = await as("H");
		// The returning player form has the same e-mail as the public new player: same kind (player).
		await openApp(page, refs.returning_player);
		assert.match(await detail(page), /같은 이메일의 같은 유형 지원서/);
		assert.doesNotMatch(await detail(page), new RegExp(refs.new_manager), "a manager application is not a duplicate");
		await page.fill('#ra-detail input[aria-label="동일인 확인 내용 (사유)"]', "동일인 확인 (가상)");
		await page.click(`#ra-detail button:text("이 지원서를 ${refs.new_player}의 중복으로 연결")`);
		await page.waitForFunction(() => document.getElementById("ra-detail").innerText.includes("중복으로 연결됨"));
		assert.equal(count("submission_links", `duplicate_id = '${ids.returning_player}' AND unlinked_at IS NULL`), 1);
		assert.equal(count("submissions"), 5, "both originals kept");
		await page.click('[data-tab="apps"]');
		await page.waitForSelector(`.ra-row:has-text("중복 → ${refs.new_player}")`);
		// Correction with the original kept.
		await openApp(page, refs.new_player);
		await qRow(page, "영어 이름").locator("button:text('정정')").click();
		await qRow(page, "영어 이름").locator(".ra-fix input[type=text]").first().fill("Corrected Name");
		await qRow(page, "영어 이름").locator('input[aria-label="정정 사유"]').fill("지원자 요청 (가상)");
		await qRow(page, "영어 이름").locator("button:text('정정 저장')").click();
		await page.waitForFunction(() => document.getElementById("ra-detail").innerText.includes("정정됨 1회"));
		assert.match(await qRow(page, "영어 이름").innerText(), /Corrected Name/);
		assert.equal(sql(`SELECT json_extract(answers_general, '$.english_name') AS n FROM submissions WHERE submission_id = '${ids.new_player}'`)[0].n, "Test Applicant", "original kept");
		assert.doesNotMatch(await detail(page), /같은 이메일의 같은 유형 지원서/, "an already linked duplicate is not offered again");
		await page.screenshot({ path: `${SHOTS}/03-detail.png`, fullPage: true });
		await context.close();
	}
	ok("detail: applicant confirmation recorded once; same-e-mail candidates linked only by hand; corrected answer shown with the original kept");

	// ── Who sees what ───────────────────────────────────────────────────────────────
	{
		const { context, page } = await as("PR");
		await openApp(page, refs.new_player);
		const text = await detail(page);
		assert.ok(text.includes("Corrected Name"));
		assert.ok(!/정정$/m.test(await page.locator("#ra-detail button").allInnerTexts().then((b) => b.join("\n"))), "no correction button");
		assert.doesNotMatch(text, /같은 이메일의 같은 유형 지원서|철회 처리/);
		assert.equal(await direct(page, "correct", { season: SEASON, id: ids.new_player, questionId: "english_name", value: "x", reason: "x" }), 403);
		assert.equal(await direct(page, "link", { season: SEASON, duplicateId: ids.manual, primaryId: ids.new_player, reason: "x" }), 403);
		assert.equal(await direct(page, "withdraw", { season: SEASON, id: ids.manual, channel: "kakao", identityVerified: true }), 403);
		assert.equal(await direct(page, `retention?season=${SEASON}`), 403);
		await context.close();
	}
	ok("a manager sees the corrected answer only; no correction, link, withdrawal or retention");

	// ── Withdrawal by the president; a withdrawal task is refused ───────────────────
	{
		const task = await as("WD");
		await openApp(task.page, refs.manual);
		assert.doesNotMatch(await detail(task.page), /철회 처리/, "no withdrawal button for a task");
		assert.equal(await direct(task.page, "withdraw", { season: SEASON, id: ids.manual, channel: "kakao", identityVerified: true }), 403);
		await task.context.close();
		const { context, page } = await as("H");
		await openApp(page, refs.manual);
		await page.click("text=철회 처리");
		await waitMsg(page, "ra-state-msg", "본인 확인을 먼저 해 주세요");
		await page.check('#ra-detail input[aria-label="본인 확인 완료"]');
		await page.click("text=철회 처리");
		await page.waitForFunction(() => document.getElementById("ra-detail").innerText.includes("철회됨"));
		assert.equal(count("withdrawals", `submission_id = '${ids.manual}' AND channel = 'kakao'`), 1);
		assert.equal(count("submissions", `submission_id = '${ids.manual}'`), 1, "not deleted");
		await page.screenshot({ path: `${SHOTS}/04-withdrawn.png`, fullPage: true });
		await context.close();
	}
	{
		const { context, page } = await as("H");
		assert.equal(await direct(page, "selection", { season: SEASON, id: ids.manual, track: "player", kind: "final", value: "accept", seen: 0 }), 409, "no new record for a withdrawn application");
		assert.equal(await direct(page, "selection", { season: SEASON, id: ids.returning_player, track: "player", kind: "final", value: "accept", seen: 0 }), 409, "nor for a linked duplicate");
		await context.close();
	}
	ok("president records a withdrawal after the identity check (a withdrawal task can't); no new selection record for withdrawn or linked applications");

	// ── Retention date ──────────────────────────────────────────────────────────────
	{
		const { context, page } = await as("V");
		assert.equal(await page.locator("#ra-retention h2").count(), 0, "vice-president: no retention section");
		await context.close();
	}
	{
		const { context, page } = await as("H");
		await page.waitForSelector("#ra-retention h2");
		assert.match(await page.locator("#ra-retention").innerText(), /선발 종료일이 아직 기록되지 않아/);
		// Made-up expired data: a selection end twenty months ago (more than six), an accepted
		// application with a contact record. Listing only; nothing is deleted yet.
		assert.equal(await direct(page, "selection", { season: SEASON, id: ids.new_manager, track: "club", kind: "final", value: "accept", seen: 0 }), 200);
		assert.equal(await direct(page, "contact", { season: SEASON, id: ids.new_manager, kind: "interview", status: "contacted" }), 200);
		const old = new Date(); old.setMonth(old.getMonth() - 20);
		const ended = old.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
		await page.fill('#ra-retention input[type=date]', ended);
		await page.click("text=선발 종료일 기록 (한 번만)");
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("다음 날부터 만료"));
		const text = await page.locator("#ra-retention").innerText();
		assert.match(text, new RegExp(`선발 종료일 ${ended}`));
		assert.match(text, /불합격·철회 지원서 \(만료 4건\)/);
		for (const r of [refs.new_player, refs.returning_player, refs.backup]) assert.match(text, new RegExp(`${r} · [^\n]*불합격·미선발`), r);
		assert.match(text, new RegExp(`${refs.manual} · [^\n]*철회`));
		assert.doesNotMatch(text, new RegExp(`${refs.new_manager} · [^\n]*불합격`), "an accepted application is not listed as expired");
		assert.match(text, /평가·연락 기록 \(만료 1건\)/);
		assert.match(text, new RegExp(`${refs.new_manager} · 평가 0건 · 연락 1건 · 업무 연결 0건 · 합격 지원서: 원본은 보존`));
		for (const secret of ["테스트지원", "Test Applicant", "Manual Entry", "Backup Person", "example.com"]) assert.ok(!text.includes(secret), `no ${secret}`);
		assert.equal(count("selection_periods"), 1);
		assert.equal(count("submissions"), 5, "listing deletes nothing");
		assert.deepEqual(await page.locator("#ra-retention button").allInnerTexts(), ["지원서 삭제", "지원서 삭제", "지원서 삭제", "지원서 삭제", "기록 삭제", "활동 종료일 기록 (한 번만)"],
			"one button per expired item; no bulk delete or export; the selection end can't be set again");
		assert.match(text, /합격 지원서\n/, "accepted ones wait for the activity end");
		await page.screenshot({ path: `${SHOTS}/05-retention.png`, fullPage: true });
		await context.close();
	}
	{
		const { context, page } = await as("V");
		assert.equal(await direct(page, "records/delete", { season: SEASON, id: ids.new_manager }), 403, "vice-president can't remove records");
		await context.close();
	}
	{
		// Removing the expired records: two taps; the application and its final decision stay.
		const { context, page } = await as("H");
		await page.waitForSelector("#ra-retention h2");
		await page.click("#ra-retention >> text=기록 삭제");
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("한 번 더 누르면 삭제"));
		assert.equal(count("contact_log", `submission_id = '${ids.new_manager}'`), 1, "one tap removes nothing");
		await page.click("#ra-retention >> text=한 번 더 누르면 삭제");
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("평가·연락 기록 (만료 0건)"));
		assert.equal(count("contact_log", `submission_id = '${ids.new_manager}'`), 0);
		assert.equal(count("record_deletions", `submission_id = '${ids.new_manager}'`), 1);
		assert.equal(count("submissions", `submission_id = '${ids.new_manager}'`), 1, "the accepted application stays");
		assert.equal(count("selection_records", `submission_id = '${ids.new_manager}' AND kind = 'final'`), 1, "the final decision stays");
		assert.equal(await direct(page, "contact", { season: SEASON, id: ids.new_manager, kind: "result", status: "contacted" }), 409, "no new contact record afterwards");
		await page.screenshot({ path: `${SHOTS}/05b-records-removed.png`, fullPage: true });
		await context.close();
	}
	{
		const { context, page } = await as("V");
		assert.equal(await direct(page, `retention?season=${SEASON}`), 403);
		assert.equal(await direct(page, "retention/end", { season: SEASON, date: "2026-01-01" }), 403);
		await context.close();
	}
	{
		// Deleting from the list: the activity end once, then two taps per application.
		const { context, page } = await as("H");
		await page.waitForSelector("#ra-retention h2");
		const act = new Date(); act.setMonth(act.getMonth() - 14);
		const actEnded = act.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
		const actInput = page.locator('#ra-retention input[aria-label="활동 종료일"]');
		await actInput.fill(actEnded);
		await page.click("text=활동 종료일 기록 (한 번만)");
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("활동 종료일 2"));
		let text = await page.locator("#ra-retention").innerText();
		assert.match(text, new RegExp(`활동 종료일 ${actEnded}`));
		assert.match(text, /합격 지원서 \(만료 1건\)/);
		assert.match(text, new RegExp(`${refs.new_manager} · [^\n]*합격`));
		assert.equal(count("activity_periods"), 1);
		await page.screenshot({ path: `${SHOTS}/05c-retention-delete.png`, fullPage: true });
		const item = (ref) => page.locator("#ra-retention li", { hasText: `${ref} · ` }).filter({ has: page.locator("button", { hasText: /지원서 삭제|한 번 더/ }) });
		await item(refs.manual).locator("button").click();
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("한 번 더 누르면 삭제"));
		assert.equal(count("submissions", `submission_id = '${ids.manual}'`), 1, "one tap removes nothing");
		await item(refs.manual).locator("button").click();
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("불합격·철회 지원서 (만료 3건)"));
		assert.equal(count("submissions", `submission_id = '${ids.manual}'`), 0);
		assert.equal(count("application_deletions", `submission_id = '${ids.manual}'`), 1);
		await item(refs.new_manager).locator("button").click();
		await item(refs.new_manager).locator("button").click();
		await page.waitForFunction(() => document.getElementById("ra-retention").innerText.includes("합격 지원서 (만료 0건)"));
		assert.equal(count("submissions", `submission_id = '${ids.new_manager}'`), 0);
		assert.equal(count("selection_records", `submission_id = '${ids.new_manager}'`), 0);
		// new_player is the kept application of a live duplicate (returning_player): refused.
		await item(refs.new_player).locator("button").click();
		await item(refs.new_player).locator("button").click();
		await page.waitForFunction(() => /연결된 중복 지원서가 있어 삭제할 수 없습니다/.test(document.getElementById("ra-retention").innerText));
		assert.equal(count("submissions", `submission_id = '${ids.new_player}'`), 1, "kept while a duplicate points at it");
		text = await page.locator("#ra-retention").innerText();
		for (const secret of ["테스트지원", "Test Applicant", "Manual Entry", "Backup Person", "example.com"]) assert.ok(!text.includes(secret), `no ${secret}`);
		await page.screenshot({ path: `${SHOTS}/05d-retention-deleted.png`, fullPage: true });
		await context.close();
	}
	{
		const { context, page } = await as("V");
		assert.equal(await direct(page, "retention/delete", { season: SEASON, id: ids.manual }), 403);
		assert.equal(await direct(page, "retention/activity-end", { season: SEASON, date: "2026-01-01" }), 403);
		await context.close();
	}
	ok("president records an old selection end once; the list fills with made-up expired applications and records, references only; records removed with two taps, application kept; activity end once, then expired applications deleted with two taps, a linked one refused; vice-president refused");

	// ── Deleting: kept application refused while a duplicate points at it ──────────
	{
		const { context, page } = await as("H");
		await openApp(page, refs.new_player);
		await page.click("text=이 지원서 삭제");
		await page.click(".ra-confirm button.ra-danger");
		await page.waitForFunction(() => /연결된 중복 지원서가 있어 삭제할 수 없습니다|has_duplicates/.test(document.body.innerText));
		assert.equal(count("submissions", `submission_id = '${ids.new_player}'`), 1);
		await context.close();
	}
	ok("an application kept by a live duplicate can't be deleted");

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
