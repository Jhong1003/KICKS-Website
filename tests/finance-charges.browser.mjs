// The 청구 tab and members' 송금 신고 on /admin/finance/, in Chrome at phone width: the built
// page (npm run build first) with the real Worker code behind it on 127.0.0.1, against SQLite
// with migrations-finance and migrations-members applied. Made-up people only.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/finance-charges.browser.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = new URL("..", import.meta.url).pathname, DIST = join(root, "dist");
if (!existsSync(join(DIST, "admin/finance/index.html"))) { console.error("run npm run build first"); process.exit(1); }

function d1(dir) {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of readdirSync(join(root, dir)).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(join(root, dir, f), "utf8"));
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { const { changes } = raw.prepare(sql).run(...args); return { meta: { changes: Number(changes) } }; },
		runSync: () => raw.prepare(sql).run(...args),
	});
	return { raw, prepare: (sql) => statement(sql),
		async batch(list) { raw.exec("BEGIN"); try { const out = list.map((s) => s.runSync()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; } } };
}
const fin = d1("migrations-finance"), mem = d1("migrations-members");
const M1 = "M_TESTTESTTESTTES1", M2 = "M_TESTTESTTESTTES2";
fin.raw.exec(`INSERT INTO people (email, name, role, added_at) VALUES ('treas@example.test', '시험 재무장', 'treasurer', 'x'), ('pres@example.test', '시험 회장', 'president', 'x')`);
mem.raw.exec(`INSERT INTO members (member_id, display_name, created_at, created_by) VALUES ('${M1}', '시험회원가', 'x', 'setup'), ('${M2}', '시험회원나', 'x', 'setup');
	INSERT INTO member_terms (member_id, season, status, changed_at, changed_by) VALUES ('${M1}', 'SP27', 'active', 'x', 'setup'), ('${M2}', 'SP27', 'active', 'x', 'setup');`);

let who = "treas@example.test";
const env = () => ({ FINANCE_DB: fin, MEMBERS_DB: mem, KICKS_CURRENT_SEASON: "SP27", FINANCE_DEV_EMAIL: who, ASSETS: { fetch() { throw Error("no assets"); } } });
const TYPE = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host}`);
	if (url.pathname.startsWith("/api/")) {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		if (!url.pathname.startsWith("/api/finance/")) { res.writeHead(404).end(); return; }
		// The Worker accepts the dev sign-in on localhost only; the page is served on 127.0.0.1.
		const local = new URL(url); local.hostname = "localhost";
		const headers = { ...req.headers, origin: req.headers.origin ? local.origin : undefined };
		const answer = await worker.fetch(new Request(local, { method: req.method, headers: Object.fromEntries(Object.entries(headers).filter(([, v]) => v != null)),
			body: chunks.length ? Buffer.concat(chunks) : undefined }), env());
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

// A book to work in, made the way the settings screen makes it.
const setupRes = await worker.fetch(new Request("http://localhost/api/finance/book/create", { method: "POST", headers: { Origin: "http://localhost", "X-Kicks-Finance": "1", "Content-Type": "application/json" },
	body: JSON.stringify({ book: "SP27", defaultDues: 3000, accounts: [{ name: "개인 계좌", opening: 50000, openingOn: "2026-12-01" }] }) }), env());
assert.equal((await setupRes.json()).status, "saved");

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const ok = (name) => console.log(`ok - ${name}`);
const shots = process.env.SHOTS;
try {
	const context = await browser.newContext({ viewport: { width: 375, height: 780 }, locale: "ko-KR", reducedMotion: "reduce" });
	await context.route("**/*", (r) => (r.request().url().startsWith(BASE) ? r.continue() : r.abort()));
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	page.on("pageerror", (e) => errors.push(String(e)));
	const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing sticks out sideways");
	const shot = async (name) => { await fits(); if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
	const tab = (name) => page.getByRole("tab", { name: new RegExp(`^${name}`) }).click();
	const flash = async (text) => { await page.locator("#fin-flash").filter({ hasText: text }).waitFor(); };

	await page.goto(`${BASE}/admin/finance/`);
	await page.locator("#fin-body").waitFor();
	await tab("청구");
	await page.getByText("아직 청구가 없습니다").waitFor();
	const form = page.locator("details.fin-more form");
	await form.locator("input[name=title]").fill("개강 회식");
	await form.locator("input[name=cents]").fill("100");
	await form.locator("input[name=payNote]").fill("재무장에게 Zelle로 보내 주세요");
	await form.locator("label", { hasText: "시험회원가" }).click();
	await form.locator("label", { hasText: "시험회원나" }).click();
	await form.locator("input[name=typed]").fill("손님하나");
	await form.getByRole("button", { name: "청구 만들기" }).click();
	await flash("저장했습니다");
	const card = page.locator(".fin-charge").first();
	await card.getByText("$33.34").waitFor();
	assert.equal(await card.getByText("$33.33").count(), 2);
	assert.equal(await card.getByText("송금 안내: 재무장에게 Zelle로 보내 주세요").count(), 1);
	await shot("charge-made");
	ok("a charge made from the form: split evenly, the extra cent on the first line");

	// A member's 송금했어요 (from My KICKS, not built yet here) appears on their line.
	const line = (name) => fin.raw.prepare("SELECT line_id, cents FROM charge_lines WHERE name = ?").get(name);
	for (const [name, member] of [["시험회원가", M1], ["시험회원나", M2]]) {
		fin.raw.prepare("INSERT INTO pay_reports (book_id, client_id, charge_line_id, member_ref, cents, pay_method, reported_at) VALUES ('SP27', ?, ?, ?, ?, 'Zelle', '2027-02-09T01:00:00Z')")
			.run(`browser-${member}`, line(name).line_id, member, line(name).cents);
	}
	await page.reload();
	await page.locator("#fin-body").waitFor();
	await page.getByRole("button", { name: /회원의 송금 신고 2건/ }).click();
	await page.locator(".fin-report").first().waitFor();
	assert.equal(await page.locator(".fin-report").count(), 2);
	await shot("charge-reports");
	const rowOf = (name) => page.locator(".fin-charge tr", { hasText: name });
	await rowOf("시험회원가").getByRole("button", { name: "납부 확인" }).click();
	await flash("저장했습니다");
	await rowOf("시험회원가").getByText("납부 확인 · ").waitFor();
	assert.equal(fin.raw.prepare("SELECT state FROM pay_reports WHERE member_ref = ?").get(M1).state, "confirmed");
	ok("confirming the payment books it and settles the member's report");

	await rowOf("시험회원나").getByRole("button", { name: "반려" }).click();
	await page.locator("#fin-dialog textarea[name=reason]").fill("입금이 아직 보이지 않아요");
	await page.locator("#fin-dialog").getByRole("button", { name: "확인" }).click();
	await flash("저장했습니다");
	await page.locator(".fin-report").first().waitFor({ state: "detached" });
	assert.equal(fin.raw.prepare("SELECT reason FROM pay_reports WHERE member_ref = ?").get(M2).reason, "입금이 아직 보이지 않아요");
	ok("a report turned down with a reason");

	await rowOf("시험회원가").getByRole("button", { name: "환불" }).click();
	await page.locator("#fin-dialog input[name=cents]").fill("5");
	await page.locator("#fin-dialog").getByRole("button", { name: "환불 기록" }).click();
	await flash("저장했습니다");
	await rowOf("시험회원가").getByText("환불 $5.00").waitFor();
	await tab("장부");
	await page.getByText("청구 환불").first().waitFor();
	await page.locator("small.fin-src", { hasText: /^청구/ }).first().waitFor();
	await shot("ledger");
	ok("a refund on the line; the ledger shows both, labelled 청구");

	await tab("회비");
	const add = page.locator("details.fin-more", { hasText: "회비 명단에 추가" });
	if (!(await add.evaluate((d) => d.open))) await add.locator("summary").click(); // open already while the list is empty
	await page.locator("label", { hasText: "시험회원나" }).click();
	await page.getByRole("button", { name: "명단에 추가" }).click();
	await flash("저장했습니다");
	await page.locator("tr", { hasText: "시험회원나" }).getByText("회원 시험회원나").waitFor();
	assert.equal(fin.raw.prepare("SELECT member_ref FROM dues_members WHERE name = '시험회원나'").get().member_ref, M2);
	await shot("dues");
	ok("a member who isn't a player put on the dues list, linked to their member id");
	assert.deepEqual(errors, []);
} finally {
	await browser.close();
	server.close();
}
