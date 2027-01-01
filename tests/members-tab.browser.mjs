// The president's 회원 tab end to end on this computer: the recruiting admin page (astro dev
// on 127.0.0.1:4321) through the local recruitment Worker (127.0.0.1:8798) against
// wrangler's local D1, in Chrome via Playwright. Made-up members, players and requests only
// (d1/local_members.mjs); the sign-in is the local Worker's stand-in.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-tab.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { checkLocalOnly, RECRUIT_TARGET } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", ADMIN = `${BASE}/admin/recruitment/`;
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", ADMIN]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;

async function open(code, width = 1280) {
	const context = await browser.newContext({ viewport: { width, height: 844 }, locale: "ko-KR", reducedMotion: "reduce" });
	await context.addCookies([{ name: "kicks-local-as", value: code, url: BASE }]);
	await context.route("**/*", (route) => /^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(route.request().url()) ? route.continue() : (outside.push(route.request().url()), route.abort()));
	const page = await context.newPage();
	page.on("pageerror", (e) => errors.push(String(e)));
	page.on("response", (r) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()}`); });
	await page.goto(ADMIN);
	await page.waitForFunction(() => !document.getElementById("ra-body").hidden || !document.getElementById("ra-error").hidden);
	return page;
}
const said = (page, text) => page.waitForFunction((t) => document.getElementById("mt-msg").textContent.includes(t), text);
const request = (page, name) => page.locator(`[data-request="${name}"]`);
const member = (page, name) => page.locator(`[data-member="${name}"]`);

try {
	for (let i = 0; i < 240 && !(await up(ADMIN) && await up(`${BASE}/api/members/admin/me`)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: "chrome", headless: true });

	for (const code of ["V", "MEMBER"]) {
		const page = await open(code);
		assert.equal(await page.locator("#ra-tab-members").isHidden(), true, code);
		assert.equal(await page.evaluate(async () => (await fetch("/api/members/admin/members")).status), 403, code);
		await page.context().close();
	}
	ok("vice president and an ordinary member: no tab, and the API refuses them");

	const page = await open("H");
	await page.click("#ra-tab-members");
	await request(page, "김시험").waitFor();
	assert.equal(await page.textContent("#mt-req-title"), "승인 대기 16건");
	assert.equal(await page.textContent("#mt-approve"), "선택한 9명 승인", "only clear matches are ticked beforehand");
	assert.equal(await request(page, "문신입").locator("input[type=checkbox]").isChecked(), false);
	assert.equal(await request(page, "장샘플").first().locator("input[type=checkbox]").count(), 0, "same name twice: no tick");
	assert.match(await request(page, "서가정").textContent(), /이미 다른 회원과 연결된 선수 \(서가정\)/);
	assert.equal(await request(page, "임가짜").getByText("이 요청만 승인").count(), 0, "a registered address can't be approved");
	ok("requests: matches ticked, the rest marked with what to look at");

	// A player picked by hand takes the request out of the ones approved together.
	await request(page, "한시범").locator("summary").click();
	await request(page, "한시범").locator("select").selectOption("");
	assert.equal(await page.textContent("#mt-approve"), "선택한 8명 승인");
	await request(page, "한시범").locator("input[type=checkbox]").check();
	assert.equal(await request(page, "한시범").locator("select").inputValue(), "P911", "ticked again: back to the matched player");

	await page.selectOption("#mt-day", { index: 1 });
	await page.fill("#mt-from", "19:00");
	await page.dispatchEvent("#mt-from", "change");
	assert.equal(await request(page, "한시범").count(), 0, "outside the time shown");
	await page.check("#mt-all");
	assert.equal(await page.textContent("#mt-approve"), "선택한 10명 승인");
	assert.equal(await page.textContent("#mt-picked"), "2명은 선수 연결 없이 승인");
	await page.click("#mt-approve");
	await said(page, "10명 중 10명을 처리했습니다.");
	assert.equal(await page.textContent("#mt-req-title"), "승인 대기 6건", "the request outside the time still waits");
	ok("approving one evening's requests together leaves the others waiting");

	await request(page, "장샘플").first().getByText("이 요청만 승인").click();
	await said(page, "장샘플 님을 승인했습니다.");
	assert.match(await request(page, "장샘플").textContent(), /이미 다른 회원과 연결된 선수/);
	await request(page, "장샘플").getByRole("button", { name: "거절" }).click();
	assert.equal(await page.textContent("#mt-req-title"), "승인 대기 5건", "one press refuses nothing");
	await request(page, "장샘플").getByRole("button", { name: "한 번 더" }).click();
	await said(page, "거절했습니다");
	ok("one of two with the same name approved, the other refused on the second press");

	await page.click("#mt-mem-title");
	const one = member(page, "문신입");
	assert.equal(await one.count(), 0, "not approved yet");
	await member(page, "배신입").locator("summary").click();
	await member(page, "배신입").locator("select").selectOption({ label: "오연출" });
	await member(page, "배신입").getByRole("button", { name: "연결", exact: true }).click();
	await said(page, "연결했습니다");
	assert.match(await member(page, "배신입").textContent(), /선수 연결: 오연출/);
	await member(page, "배신입").locator("summary").click();
	await member(page, "배신입").getByRole("button", { name: "선수 연결 해제" }).click();
	await member(page, "배신입").getByRole("button", { name: "한 번 더" }).click();
	await said(page, "풀었습니다");
	assert.match(await member(page, "배신입").textContent(), /선수 연결 없음/);
	ok("a newcomer linked to a player later, and the link taken back");

	// Names corrected: a waiting request's and a member's, each looked at again under the new name.
	const fix = async (row, now, name) => {
		if (!(await row.getByLabel(`${now} 이름`).isVisible())) await row.locator("summary").last().click();
		await row.getByLabel(`${now} 이름`).fill(name);
		await row.getByRole("button", { name: "이름 저장" }).click();
	};
	await page.click("#mt-req-title");
	await page.selectOption("#mt-day", "");
	await fix(request(page, "한시범"), "한시범", "한시범");
	await said(page, "이름이 그대로입니다.");
	await fix(request(page, "한시범"), "한시범", "  ");
	await said(page, "이름을 적어 주세요.");
	await fix(request(page, "한시범"), "한시범", "서가정");
	await said(page, "이름을 고쳤습니다.");
	assert.equal(await request(page, "서가정").count(), 2);
	assert.match(await request(page, "서가정").first().textContent(), /같은 이름의 요청이 또 있음/);
	assert.equal(await request(page, "서가정").first().locator('input[type="checkbox"]').count(), 0, "no tick any more");
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/rename-request.png`, fullPage: true });
	await fix(request(page, "서가정").filter({ hasText: "m5@example.test" }), "서가정", "한시밤");
	await request(page, "한시밤").waitFor();
	assert.match(await request(page, "한시밤").textContent(), /같은 이름의 선수 없음/);
	assert.equal(await request(page, "임가짜").getByText("이름 고치기").count(), 0, "a request that can only be refused");
	await page.click("#mt-mem-title");
	await fix(member(page, "민신입"), "민신입", "배신입");
	await said(page, "이름을 고쳤습니다. 이름이 같은 회원이 또 있습니다.");
	const twin = member(page, "배신입").filter({ hasText: "m4@example.test" });
	await fix(twin, "배신입", "한시범");
	await said(page, "이름을 고쳤습니다. 이름이 같은 선수(한시범)와 연결되었습니다.");
	assert.match(await member(page, "한시범").textContent(), /선수 연결: 한시범 \(자동\)/);
	await fix(member(page, "김시험"), "김시험", "김시혐");
	await said(page, "이름을 고쳤습니다.");
	assert.match(await member(page, "김시혐").textContent(), /선수 연결: 김시험/, "the link and the player's name stay");
	await member(page, "김시혐").locator("summary").click();
	if (process.env.SHOTS) await member(page, "김시혐").screenshot({ path: `${process.env.SHOTS}/rename-member.png` });
	// Corrected on another screen meanwhile: this one's older name writes nothing.
	await page.evaluate(async () => {
		const list = await (await fetch("/api/members/admin/members")).json(), m = list.members.find((x) => x.name === "김시혐");
		await fetch("/api/members/admin/member/rename", { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Members-Admin": "1" }, body: JSON.stringify({ memberId: m.memberId, name: "김시험", from: "김시혐" }) });
	});
	await fix(member(page, "김시혐"), "김시혐", "옛화면");
	await said(page, "그사이 다른 곳에서 바뀌어 저장하지 않았습니다.");
	assert.deepEqual([await member(page, "김시험").count(), await member(page, "옛화면").count()], [1, 0]);
	ok("names corrected on requests and members; looked at again, links and players' names kept, an old screen refused");

	// Linked by name alone when staff are registered; a doubt is left for the president, with the reason.
	const register = async (name, email) => {
		await page.click("#ra-tab-staffops");
		await page.waitForFunction(() => !document.getElementById("so-register").disabled);
		await page.fill("#so-name", name);
		await page.fill("#so-email", email);
		await page.locator("#so-reg-roles").locator('input[value="CL"]').check();
		await page.check("#so-identity");
		await page.click("#so-register");
		await page.waitForFunction((n) => document.getElementById("so-reg-msg").textContent.startsWith("저장했습니다.") && document.getElementById("so-list").textContent.includes(n), name);
		const text = await page.textContent("#so-reg-msg");
		await page.click("#ra-tab-members");
		await member(page, name).waitFor();
		return text;
	};
	assert.equal(await register("오연출", "staff1@example.test"), "저장했습니다.");
	assert.match(await member(page, "오연출").textContent(), /선수 연결 확인 필요: 이름이 같은 선수가 있지만 전에 연결을 푼 적이 있습니다\./);
	assert.equal(await register("임가짜", "staff2@example.test"), "저장했습니다.");
	assert.match(await member(page, "임가짜").textContent(), /이름이 같은 가입 요청이 기다리고 있습니다/);
	assert.match(await page.textContent("#mt-look"), /선수 연결 확인 필요 \(2명\)/);
	await page.selectOption("#mt-show", "look");
	assert.deepEqual(await page.locator("[data-member]").evaluateAll((l) => l.map((x) => x.dataset.member).sort()), ["오연출", "임가짜"]);
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/members-look.png` });
	await page.click("#mt-req-title");
	await request(page, "임가짜").getByRole("button", { name: "거절" }).click();
	await request(page, "임가짜").getByRole("button", { name: "한 번 더" }).click();
	await said(page, "거절했습니다");
	await page.click("#mt-mem-title");
	await page.selectOption("#mt-show", "");
	assert.match(await member(page, "임가짜").textContent(), /선수 연결: 임가짜 \(자동\)/, "nothing in the way any more: linked by itself");
	await member(page, "임가짜").locator("summary").click();
	await member(page, "임가짜").getByRole("button", { name: "선수 연결 해제" }).click();
	await member(page, "임가짜").getByRole("button", { name: "한 번 더" }).click();
	await said(page, "풀었습니다");
	assert.match(await member(page, "임가짜").textContent(), /전에 연결을 푼 적이 있습니다/, "taken back, it stays so");
	ok("linked by name: by itself when clear, a reason to look when not, never again once taken back");

	await page.selectOption("#mt-season", { index: 1 });
	await page.selectOption("#mt-show", "unchecked");
	const waiting = await page.locator("[data-member]").count();
	assert.ok(waiting > 10, "more than one part");
	await page.check("#mt-mall");
	await page.click("#mt-activate");
	await said(page, `${waiting}명 중 ${waiting}명을 처리했습니다.`);
	assert.equal(await page.locator("[data-member]").count(), 0);
	ok("next semester: everyone not yet checked marked active together, in parts");

	await page.click("#ra-tab-staffops");
	await page.waitForFunction(() => /쓸 수 있는 회장/.test(document.getElementById("so-presidents").textContent));
	await page.locator("#so-list", { hasText: "Test MD" }).waitFor();
	assert.equal(await page.locator("#so-list", { hasText: "김시험" }).count(), 0, "the staff tab lists staff only");
	assert.equal(await page.locator("#so-list", { hasText: "Test MD" }).count(), 1);
	await page.selectOption("#so-member", { label: "김시험 · m7@example.test" });
	const card = page.locator("#so-member-card");
	await card.locator("summary").click();
	await card.locator('input[value="MM"]').check();
	await card.getByRole("button", { name: "추가", exact: true }).click();
	await page.locator("#so-list", { hasText: "김시험" }).waitFor();
	ok("staff tab: staff only; an ordinary member given a first role moves there");

	// A lost phone: one member's sign-ins ended from the tab, on the second press.
	const lost = await (await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR" })).newPage();
	await lost.goto(`${BASE}/my/`);
	await lost.locator('[data-state]:visible a[href^="/auth/login"]').first().click();
	await lost.getByRole("link", { name: "m2@example.test", exact: true }).click();
	await lost.locator('[data-state="member"]').waitFor();
	const signedIn = () => lost.evaluate(async () => (await (await fetch("/api/auth/join", { cache: "no-store" })).json()).state);
	const md = page.locator("#so-list .ra-track", { hasText: "Test MD" });
	await md.locator('[data-act="sign-out"]').click();
	await md.getByRole("button", { name: "한 번 더 누르면 모든 기기에서 로그아웃" }).click();
	await md.getByText("지금 로그인된 기기가 없습니다.").waitFor();
	await page.click("#ra-tab-members");
	await page.click("#mt-mem-title");
	await page.selectOption("#mt-show", "");
	await member(page, "신모형").locator("summary").click();
	await member(page, "신모형").getByRole("button", { name: "로그인 끊기" }).click();
	assert.equal(await signedIn(), "member", "one press ends nothing");
	await member(page, "신모형").getByRole("button", { name: "한 번 더" }).click();
	await said(page, "신모형 님의 로그인을 모두 끊었습니다.");
	assert.equal(await signedIn(), "signed_out");
	await lost.context().close();
	ok("one person's sign-ins ended from either tab; their phone is out at once");

	// An answer lost after the server did the work: not counted as done or as failed.
	await page.click("#ra-tab-members");
	await page.click("#mt-mem-title");
	await page.selectOption("#mt-season", { index: 0 });
	await page.selectOption("#mt-show", "");
	await page.selectOption("#mt-show", "unchecked");
	await member(page, "Test NH").locator("input[type=checkbox]").check();
	await page.route("**/api/members/admin/terms", async (route) => { await route.fetch(); return route.abort("connectionreset"); });
	await page.click("#mt-activate");
	await said(page, "1명은 처리됐는지 확인하지 못했으니");
	assert.equal(await member(page, "Test NH").count(), 0, "the fresh list shows it was saved");
	await page.unroute("**/api/members/admin/terms");
	ok("an answer lost on the way is said to be unclear, and the fresh list shows the truth");

	// First part: one member unclear. Second part: no answer. The rest is never sent.
	await page.selectOption("#mt-season", { index: 1 });
	await page.selectOption("#mt-show", "");
	await page.evaluate(() => {
		window.realFetch = window.fetch;
		let n = 0;
		window.fetch = async (url, init) => {
			if (!String(url).endsWith("/terms")) return window.realFetch(url, init);
			if (++n > 1) throw new TypeError("no answer");
			const { items } = JSON.parse(init.body);
			return new Response(JSON.stringify({ ok: true, results: items.map((x, i) => ({ memberId: x.memberId, status: i ? "saved" : "unavailable" })) }), { headers: { "Content-Type": "application/json" } });
		};
	});
	await page.route("**/api/members/admin/members", async (route) => {
		const r = await route.fetch(), body = await r.json();
		for (const m of body.members) m.seasons[body.seasons[1]] = { term: null, rev: null, staff: false };
		return route.fulfill({ response: r, json: body });
	});
	await page.click("#ra-tab-members");
	await page.waitForFunction(() => document.querySelectorAll("[data-member] input[type=checkbox]").length > 16);
	const all = await page.locator("[data-member] input[type=checkbox]").count();
	await page.check("#mt-mall");
	await page.click("#mt-activate");
	await said(page, `${all}명 중 7명을 처리했습니다. 9명은 처리됐는지 확인하지 못했으니`);
	assert.match(await page.textContent("#mt-msg"), new RegExp(`${all - 16}명은 처리하지 않았습니다`));
	await page.evaluate(() => { window.fetch = window.realFetch; });
	await page.unroute("**/api/members/admin/members");
	ok("mixed failures: done, unclear and not-sent each counted right");

	// No longer the president: the next answer clears every name and address.
	await page.selectOption("#mt-show", "");
	assert.ok(await page.locator("[data-member]").count() > 0);
	await page.context().addCookies([{ name: "kicks-local-as", value: "V", url: BASE }]);
	await page.click("#ra-tab-members");
	await said(page, "회장만 할 수 있습니다.");
	assert.equal(await page.locator("[data-member], [data-request]").count(), 0);
	assert.doesNotMatch(await page.locator("#mt-root").innerHTML(), /@example\.test/);
	assert.equal(await page.locator("#mt-views").isHidden(), true);
	assert.equal(await page.locator("#mt-show").inputValue(), "");
	// The same, noticed by the recruiting page's own sign-in check.
	await page.context().addCookies([{ name: "kicks-local-as", value: "H", url: BASE }]);
	await page.reload();
	await page.waitForSelector("#ra-tab-members:not([hidden])");
	await page.click("#ra-tab-members");
	await request(page, "배신입").or(page.locator("[data-request]")).first().waitFor();
	await page.context().addCookies([{ name: "kicks-local-as", value: "V", url: BASE }]);
	await page.dispatchEvent("#ra-season", "change");
	await page.waitForSelector("#ra-tab-members", { state: "hidden" });
	assert.equal(await page.locator('[data-tab][aria-selected="true"]').getAttribute("data-tab"), "status");
	assert.doesNotMatch(await page.locator("#mt-root").innerHTML(), /@example\.test/);
	ok("rights lost while the tab is open, noticed either way: names and addresses go from the screen");
	await page.context().close();

	const phone = await open("H", 375);
	await phone.click("#ra-tab-members");
	await request(phone, "문신입").waitFor();
	for (const view of ["#mt-req-title", "#mt-mem-title"]) {
		await phone.click(view);
		await phone.locator("[data-request]:visible summary, [data-member]:visible summary").evaluateAll((l) => l.forEach((x) => x.click()));
		assert.ok(await phone.getByRole("button", { name: "이름 저장" }).first().isVisible());
		assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${view}: nothing sticks out`);
		if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/phone${view.slice(1)}.png` });
	}
	ok("phone width: nothing sticks out sideways");
	assert.deepEqual(errors, []);
	assert.deepEqual(outside, []);
	ok("no page error, no 5xx, nothing sent outside this computer");
} finally {
	await browser?.close();
	const ended = new Promise((r) => dev.once("exit", r));
	dev.kill("SIGTERM");
	await ended;
	await new Promise((r) => setTimeout(r, 1000));
	reset();
}
