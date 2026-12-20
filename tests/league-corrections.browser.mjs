// Fixing a confirmed week and a player's name on /admin/, in Chrome at phone width: the
// built page (npm run build first) with the real Worker code behind it on 127.0.0.1,
// against SQLite with migrations-league applied. Made-up league and people only.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/league-corrections.browser.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = new URL("..", import.meta.url).pathname, DIST = join(root, "dist");
if (!existsSync(join(DIST, "admin/index.html"))) { console.error("run npm run build first"); process.exit(1); }

const L = "ZZ99-L1", M = (w, n) => `${L}-W0${w}-M0${n}`;
const raw = new DatabaseSync(":memory:");
raw.exec("PRAGMA foreign_keys = ON");
for (const f of readdirSync(join(root, "migrations-league")).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(join(root, "migrations-league", f), "utf8"));
raw.exec(`
	INSERT INTO seasons VALUES ('ZZ99', 'Test', 0);
	INSERT INTO leagues VALUES ('${L}', 'ZZ99', 1, 0);
	INSERT INTO teams (league_id, team_id, name, color, sort_order) VALUES ('${L}', 'T1', '레드', '#d64545', 0), ('${L}', 'T2', '블루', '#2f6fd6', 1);
	INSERT INTO players (player_id, name, status, sort_order) VALUES ('P901', '가나다', 'active', 0), ('P902', '라마바', 'active', 1), ('P903', '사아자', 'active', 2), ('P904', '차카타', 'active', 3), ('P905', '떠난이', 'inactive', 4);
	INSERT INTO matches (match_id, league_id, week, round, home_team_id, away_team_id, status, home_score, away_score, sort_order) VALUES
		('${M(1, 1)}', '${L}', 1, 1, 'T1', 'T2', 'played', 1, 0, 0), ('${M(1, 2)}', '${L}', 1, 2, 'T2', 'T1', 'played', 0, 0, 1), ('${M(2, 1)}', '${L}', 2, 1, 'T1', 'T2', 'scheduled', NULL, NULL, 2);
	INSERT INTO league_weeks (league_id, week, approved_at) VALUES ('${L}', 1, 'x'), ('${L}', 2, NULL);
	INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('${L}', 1, 'P901', 'T1', 2, 0), ('${L}', 1, 'P902', 'T1', 2, 1), ('${L}', 1, 'P903', 'T2', 2, 2), ('${L}', 1, 'P904', 'T2', 0, 3);
	INSERT INTO goal_events (client_id, match_id, for_team_id, minute, elapsed_s, scorer_player_id, sort_order) VALUES ('goal-old-1', '${M(1, 1)}', 'T1', 3, 150, 'P901', 0);
	INSERT INTO accounts VALUES ('owner@example.test', '시험 회장', 'owner', 'x', NULL), ('manager@example.test', '시험 매니저', 'manager', 'x', NULL),
		('vp@example.test', '시험 부회장', 'owner', 'x', NULL);`);
const statement = (sql, args = []) => ({
	bind: (...next) => statement(sql, next),
	async first() { return raw.prepare(sql).get(...args) ?? null; },
	async all() { return { results: raw.prepare(sql).all(...args) }; },
	runSync: () => raw.prepare(sql).run(...args),
});
const db = {
	prepare: (sql) => statement(sql),
	async batch(list) { raw.exec("BEGIN"); try { const out = list.map((s) => s.runSync()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; } },
};
const one = (sql) => ({ ...raw.prepare(sql).get() });

let who = "owner@example.test", loseAnswer = false;
const posts = [];
const TYPE = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host}`);
	if (url.pathname.startsWith("/api/")) {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		if (req.method === "POST") posts.push({ who, path: url.pathname });
		if (!url.pathname.startsWith("/api/league/")) { res.writeHead(404).end(); return; }
		const answer = await worker.fetch(new Request(url, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), { LEAGUE_DB: db, LEAGUE_DEV_EMAIL: who });
		// A vice president (editor) signs in only with a Google session; here their /me answer stands in for it.
		if (who === "vp@example.test" && url.pathname === "/api/league/me") {
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ email: who, role: "editor", name: "시험 부회장", canCorrect: true }));
			return;
		}
		if (loseAnswer && url.pathname.endsWith("/correct")) { loseAnswer = false; res.writeHead(502, { "Content-Type": "text/html" }).end("bad gateway"); return; }
		res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
		return;
	}
	let file = join(DIST, decodeURIComponent(url.pathname));
	if (url.pathname.endsWith("/")) file = join(file, "index.html");
	if (!file.startsWith(DIST) || !existsSync(file)) { res.writeHead(404).end(); return; }
	res.writeHead(200, { "Content-Type": TYPE[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const ok = (name) => console.log(`ok - ${name}`);
const shots = process.env.SHOTS;
try {
	const open = async (path) => {
		const context = await browser.newContext({ viewport: { width: 375, height: 780 }, locale: "ko-KR", reducedMotion: "reduce" });
		await context.route("**/*", (r) => (r.request().url().startsWith(BASE) ? r.continue() : r.abort()));
		const page = await context.newPage();
		page.setDefaultTimeout(8000);
		page.on("pageerror", (e) => errors.push(String(e)));
		await page.goto(BASE + path);
		await page.locator("#adm-body").waitFor();
		return page;
	};
	const fits = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing sticks out sideways");
	const shot = async (page, name) => { await fits(page); if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
	const tap = (page, name, exact = true) => page.getByRole("button", { name, exact }).click();
	const tab = (page, name) => page.getByRole("tab", { name, exact: true }).click();

	who = "manager@example.test";
	const mgr = await open(`/admin/?league=${L}&week=1`);
	assert.equal(await mgr.locator("#adm-fix-start").count(), 0);
	assert.equal(await mgr.getByRole("tab", { name: "선수 이름" }).count(), 0);
	ok("a manager sees a confirmed week but nothing to fix it with");

	who = "vp@example.test";
	const vp = await open(`/admin/?league=${L}&week=2`);
	await vp.getByText(/아직 확정 전인 주차예요/).waitFor();
	assert.equal(await vp.getByRole("tab", { name: "확인·확정" }).count(), 0, "no 확정 for the vice president");
	assert.equal(await vp.getByRole("tab", { name: "선수 이름" }).count(), 1);
	await vp.locator(`[data-match="${M(2, 1)}"]`).click();
	assert.equal(await vp.getByText("킥오프").count(), 0, "an open week is read-only for them");
	assert.equal(await vp.getByRole("button", { name: /골 추가/ }).count(), 0);
	const vp1 = await open(`/admin/?league=${L}&week=1`);
	await vp1.locator("#adm-fix-start").waitFor(); // a confirmed week offers 기록 고치기
	ok("a vice president fixes confirmed weeks and names, and can't enter or confirm an open week");

	who = "owner@example.test";
	const page = await open(`/admin/?league=${L}&week=1`);
	await shot(page, "1-confirmed");
	await page.click("#adm-fix-start");
	assert.ok(await page.locator("#adm-week").isDisabled());
	await page.locator(`[data-match="${M(1, 1)}"]`).click();
	assert.equal(await page.getByText("킥오프").count(), 0, "no clock while fixing");
	await shot(page, "2-match");
	// The goal was 라마바's, from 가나다's pass.
	await tap(page, "이 골 고치기");
	await page.locator("#adm-sheet").getByRole("button", { name: "라마바" }).click();
	await page.locator("#adm-sheet").getByRole("button", { name: "가나다" }).click();
	await page.getByText("저장 전", { exact: true }).waitFor();
	// And one was missing, with no time.
	await tap(page, "블루 골 추가", false);
	await page.locator("#adm-sheet").getByRole("button", { name: "사아자" }).click();
	await page.getByRole("button", { name: /도움 없음/ }).click();
	assert.equal(one("SELECT COUNT(*) n FROM goal_events").n, 1, "nothing is sent yet");
	await tap(page, "고친 것 2개 확인하고 저장");
	await shot(page, "3-confirm");
	assert.match(await page.textContent("#adm-sheet-body"), /1 : 0 → 1 : 1/);
	await page.click("#adm-fix-save");
	await page.getByText(/골에 시간이 없어요/).waitFor();
	await shot(page, "4-blocked");
	assert.equal(one("SELECT COUNT(*) n FROM goal_events").n, 1);
	ok("a change that breaks the week is refused with the reason, and nothing is saved");

	await tap(page, "계속 고치기");
	// The goal added just now gets its time: still one change. A − / + tap right before saving counts too.
	await page.getByRole("button", { name: "이 골 고치기" }).nth(1).click();
	await page.getByLabel("분", { exact: true }).fill("11");
	await page.getByLabel("초", { exact: true }).fill("20");
	await page.locator("#adm-sheet").getByRole("button", { name: "사아자" }).click();
	await page.getByRole("button", { name: /도움 없음/ }).click();
	await page.getByRole("button", { name: "시간 뒤로" }).nth(0).click();
	await tap(page, "고친 것 2개 확인하고 저장");
	assert.match(await page.textContent("#adm-sheet-body"), /→ 2'33" 라마바/);
	await tap(page, "계속 고치기");
	// A goal added by mistake, its time moved, then deleted at once: nothing of it is left.
	await tap(page, "레드 골 추가", false);
	await page.getByLabel("분", { exact: true }).fill("8");
	await page.getByLabel("초", { exact: true }).fill("0");
	await page.locator("#adm-sheet").getByRole("button", { name: "가나다" }).click();
	await page.getByRole("button", { name: /도움 없음/ }).click();
	const wrong = page.locator(".adm-goal").filter({ hasText: "8'00" });
	await wrong.getByRole("button", { name: "시간 뒤로" }).click();
	const row = page.locator(".adm-goal").filter({ hasText: "8'03" });
	await row.getByRole("button", { name: "이 골 지우기" }).click();
	await row.getByRole("button").last().click();
	await page.waitForTimeout(1700);
	await page.getByRole("button", { name: "고친 것 2개 확인하고 저장" }).waitFor();
	await tap(page, "‹ 경기 목록");
	await page.locator(`[data-match="${M(1, 2)}"]`).click();
	await tap(page, "취소된 경기로 바꾸기");
	await tab(page, "출석");
	await tap(page, "차카타 불참");
	await shot(page, "5-attendance");
	await tap(page, "고친 것 4개 확인하고 저장");
	assert.equal(await page.getByLabel("고친 이유").count(), 0, "no reason asked");
	// The answer gets lost on the way back: pressing again must not do it twice.
	loseAnswer = true;
	await page.click("#adm-fix-save");
	await page.getByText(/저장했는지 알 수 없어요/).waitFor();
	await page.click("#adm-fix-save");
	await page.getByRole("heading", { name: "저장했어요" }).waitFor();
	await shot(page, "6-saved");
	await tap(page, "확인");
	assert.deepEqual(one(`SELECT home_score h, away_score a FROM matches WHERE match_id = '${M(1, 1)}'`), { h: 1, a: 1 });
	assert.equal(one(`SELECT status s FROM matches WHERE match_id = '${M(1, 2)}'`).s, "cancelled");
	assert.equal(one("SELECT games g FROM attendance WHERE player_id = 'P904'").g, 2);
	assert.deepEqual(one("SELECT scorer_player_id s, assist_player_id a, elapsed_s e FROM goal_events WHERE voided_at IS NULL AND for_team_id = 'T1'"), { s: "P902", a: "P901", e: 153 });
	assert.equal(one("SELECT COUNT(*) n FROM goal_events WHERE voided_at IS NULL").n, 2);
	assert.equal(one("SELECT published_version v FROM publish_state").v, 1);
	assert.equal(one("SELECT COUNT(*) n FROM change_log WHERE table_name = 'league_weeks' AND reason = '확정 후 수정'").n, 1);
	assert.equal(await page.locator("#adm-fixbar").isVisible(), false);
	ok("fixes to goals, a match and attendance are saved together, once");

	await page.click("#adm-fix-start");
	await tap(page, "차카타 출석");
	await tap(page, "사아자 출석");
	raw.exec(`UPDATE league_weeks SET draft_version = draft_version + 1 WHERE week = 1; UPDATE attendance SET games = 1 WHERE week = 1 AND player_id = 'P904'`);
	await tap(page, "고친 것 2개 확인하고 저장");
	await page.click("#adm-fix-save");
	await page.getByText(/같은 곳을 고친 1개는 뺐어요/).waitFor();
	assert.equal(await page.getByRole("button", { name: "고친 것 1개 확인하고 저장" }).count(), 1);
	await tap(page, "그만두기");
	await tap(page, "버리고 그만두기");
	await page.locator("#adm-fix-start").waitFor();
	assert.equal(one("SELECT games g FROM attendance WHERE player_id = 'P904'").g, 1);
	ok("someone else's fix in between is never overwritten; leaving drops the changes");

	await tab(page, "선수 이름");
	await page.getByPlaceholder("이름 찾기").fill("라마");
	await shot(page, "7-names");
	await page.locator("#adm-namelist button").click();
	await page.getByLabel("새 이름").fill("사아자");
	await tap(page, "새 이름으로 저장");
	await page.getByText(/같은 이름의 선수가 이미 있어요/).waitFor();
	await page.getByLabel("새 이름").fill("라마사");
	await shot(page, "8-name");
	await tap(page, "새 이름으로 저장");
	await page.getByText("라마바 → 라마사").waitFor();
	await tap(page, "확인");
	assert.equal(one("SELECT name n FROM players WHERE player_id = 'P902'").n, "라마사");
	await page.locator("#adm-namelist").getByText("라마사").waitFor();
	ok("a name is fixed, a taken one refused");

	// The everyday entry still works after all this: an open week, kick-off to the goal.
	await page.selectOption("#adm-week", "2");
	await tab(page, "경기·골");
	await page.locator(`[data-match="${M(2, 1)}"]`).click();
	await tap(page, "킥오프");
	await tap(page, "레드 골 추가", false);
	await page.locator("#adm-sheet").getByRole("button", { name: "라마사" }).click();
	await page.getByRole("button", { name: /도움 없음/ }).click();
	for (let i = 0; i < 50 && one(`SELECT COUNT(*) n FROM goal_events WHERE match_id = '${M(2, 1)}'`).n === 0; i++) await page.waitForTimeout(100);
	assert.equal(one(`SELECT COUNT(*) n FROM goal_events WHERE match_id = '${M(2, 1)}'`).n, 1);
	ok("an open week is entered as before");

	// A phone holding a manager's unsent record, signed in as the vice president: nothing is
	// sent or dropped; the manager signing in again on that phone sends it.
	const ctx = await browser.newContext({ viewport: { width: 375, height: 780 }, locale: "ko-KR", reducedMotion: "reduce" });
	await ctx.route("**/*", (r) => (r.request().url().startsWith(BASE) ? r.continue() : r.abort()));
	const queued = { id: "queued-by-manager1", at: Date.now() - 60000, kind: "status", key: M(2, 1), path: "match-status", label: "경기 종료", body: { matchId: M(2, 1), status: "played", from: "scheduled" } };
	await ctx.addInitScript((item) => {
		if (localStorage.getItem("t-seeded")) return;
		localStorage.setItem("t-seeded", "1");
		localStorage.setItem("kicks-admin-queue", JSON.stringify([item]));
	}, queued);
	const shared = await ctx.newPage();
	shared.on("pageerror", (e) => errors.push(String(e)));
	who = "vp@example.test";
	posts.length = 0;
	await shared.goto(`${BASE}/admin/?league=${L}&week=2`);
	await shared.getByText(/매니저가 보내지 못한 기록 1개/).waitFor();
	await shared.waitForTimeout(6000); // past the 5 s retry timer
	await shared.evaluate(() => dispatchEvent(new Event("online")));
	await shared.waitForTimeout(300);
	assert.deepEqual(posts, [], "the vice president's phone sends none of it");
	assert.equal(await shared.evaluate(() => JSON.parse(localStorage.getItem("kicks-admin-queue")).length), 1);
	assert.equal(await shared.evaluate(() => localStorage.getItem("kicks-admin-held")), null);
	await shared.selectOption("#adm-week", "1");
	await shared.click("#adm-fix-start");
	await shared.getByText("고치는 중 · 저장 전").waitFor();
	ok("an editor leaves a manager's unsent records alone and can still fix a confirmed week");
	who = "manager@example.test";
	await shared.goto(`${BASE}/admin/?league=${L}&week=2`);
	for (let i = 0; i < 50 && one(`SELECT status s FROM matches WHERE match_id = '${M(2, 1)}'`).s !== "played"; i++) await shared.waitForTimeout(100);
	assert.equal(one(`SELECT status s FROM matches WHERE match_id = '${M(2, 1)}'`).s, "played");
	assert.equal(await shared.evaluate(() => JSON.parse(localStorage.getItem("kicks-admin-queue")).length), 0);
	ok("the manager signing in again on that phone sends it");

	// The league page's pencil: only where /admin/ left the flag and the server still says canCorrect.
	const leagueId = readdirSync(join(DIST, "league")).find((d) => existsSync(join(DIST, "league", d, "index.html")) && readFileSync(join(DIST, "league", d, "index.html"), "utf8").includes("data-fix-link"));
	assert.ok(leagueId, "a league page with a confirmed week");
	const pencil = async (as, flag) => {
		who = as;
		const c = await browser.newContext({ viewport: { width: 375, height: 780 }, locale: "ko-KR", reducedMotion: "reduce" });
		await c.route("**/*", (r) => (r.request().url().startsWith(BASE) ? r.continue() : r.abort()));
		if (flag) await c.addInitScript(() => { if (!sessionStorage.getItem("t")) { sessionStorage.setItem("t", "1"); localStorage.setItem("kicks-can-fix", "1"); } });
		const p = await c.newPage();
		p.on("pageerror", (e) => errors.push(String(e)));
		posts.length = 0;
		const meCalls = [];
		p.on("request", (r) => { if (r.url().includes("/api/league/me")) meCalls.push(r.url()); });
		const answered = flag ? p.waitForResponse((r) => r.url().includes("/api/league/me")) : null;
		await p.goto(`${BASE}/league/${leagueId}/#results`);
		if (answered) await answered;
		await p.waitForTimeout(300);
		const shown = await p.locator("[data-fix-link]:visible").count();
		const href = shown ? await p.locator("[data-fix-link]:visible").first().getAttribute("href") : null;
		const left = await p.evaluate(() => localStorage.getItem("kicks-can-fix"));
		await c.close();
		return { shown, href, left, meCalls: meCalls.length };
	};
	const stale = await pencil("nobody@example.test", true);
	assert.deepEqual([stale.shown, stale.left], [0, null], "signed out: no pencil, the flag is cleared");
	const visitor = await pencil("nobody@example.test", false);
	assert.deepEqual([visitor.shown, visitor.meCalls], [0, 0], "an ordinary visitor's page shows no pencil and asks nothing");
	const owner = await pencil("owner@example.test", true);
	assert.equal(owner.shown, 1);
	assert.match(owner.href, new RegExp(`^/admin/\\?league=${leagueId}&week=\\d+&fix=1$`));
	const manager = await pencil("manager@example.test", true);
	assert.deepEqual([manager.shown, manager.left], [0, null], "no pencil for a match manager; the stale flag is cleared");
	ok("the league page's pencil shows only for someone who may fix");

	// ...and it opens 기록 고치기 on that week, dropping fix=1 from the address.
	who = "owner@example.test";
	posts.length = 0;
	const fixPage = await open(`/admin/?league=${L}&week=1&fix=1`);
	await fixPage.getByText("고치는 중 · 저장 전").waitFor();
	assert.deepEqual(posts.filter((x) => x.path.endsWith("/correct")), [], "opening the fix sends nothing");
	assert.ok(!fixPage.url().includes("fix=1"));
	assert.equal(await fixPage.evaluate(() => localStorage.getItem("kicks-can-fix")), "1", "/admin/ leaves the flag for the league pages");
	posts.length = 0;
	// Opening never saves anything; an open week, a league the link names but isn't there (it falls back to this league's confirmed week 1), or a manager opens no fix.
	for (const [as, path] of [["owner@example.test", `/admin/?league=${L}&week=2&fix=1`], ["owner@example.test", `/admin/?league=ZZ98-L1&week=1&fix=1`], ["manager@example.test", `/admin/?league=${L}&week=1&fix=1`]]) {
		who = as;
		const p = await open(path);
		await p.locator("#adm-pill").getByText(/./).first().waitFor();
		assert.equal(await p.getByText("고치는 중 · 저장 전").count(), 0, `${as} ${path}: no fix mode`);
	}
	assert.deepEqual(posts.filter((x) => x.path.endsWith("/correct")), [], "opening the link sends no correction");
	ok("the pencil's link opens the fix straight away, and only on a confirmed week it names");
	assert.deepEqual(errors, []);
} finally {
	await browser.close();
	server.close();
}
