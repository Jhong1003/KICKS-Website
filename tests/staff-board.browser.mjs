// The staff page (/staff/) end to end on this computer: astro dev on 127.0.0.1:4321 behind
// the local recruitment Worker (127.0.0.1:8798), wrangler's local D1 and the made-up staff of
// d1/recruit_dev.mjs (h@, v@, tr@, pr@, ev@ = a match manager, member@ = no role). Google is
// the local Worker's made-up account list.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/staff-board.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
// SHOTS=<folder> also saves phone and desktop screenshots there.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { checkLocalOnly, RECRUIT_TARGET } from "../d1/local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", STAFF = `${BASE}/staff/`, SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", STAFF]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const DESK = { viewport: { width: 1440, height: 900 } };

async function open(options = DESK) {
	const context = await browser.newContext({ locale: "ko-KR", reducedMotion: "reduce", ...options });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) return route.continue();
		outside.push(url);
		return route.abort();
	});
	const page = await context.newPage();
	await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	page.on("pageerror", (e) => errors.push(String(e)));
	page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
	await page.goto(STAFF);
	return page;
}
async function signedIn(account, options) {
	const page = await open(options);
	await page.locator("#st-in").waitFor({ state: "visible" });
	await page.locator("#st-in").click();
	await page.getByRole("link", { name: account, exact: true }).click();
	await page.waitForURL(/\/staff\/$/);
	return page;
}
const menu = (page) => page.locator("#st-side:visible, #st-mnav:visible").first();
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const toastSays = async (page, text) => page.locator("#st-toast.on", { hasText: text }).waitFor();
const area = (page, name) => page.locator("section.area", { has: page.locator("h3", { hasText: name }) });

try {
	for (let i = 0; i < 120 && !(await up(STAFF)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome" });

	// Signed out: only the sign-in; no menu.
	{
		const page = await open();
		await page.locator("#st-in").waitFor({ state: "visible" });
		assert.equal(await page.locator("#st-side").isHidden(), true);
		await page.context().close();
		ok("signed out: the Google sign-in only");
	}

	// An ordinary member: refused, with a way out.
	{
		const page = await signedIn("member@example.test");
		await page.locator("#st-msg", { hasText: "역할이 있는 사람만" }).waitFor();
		assert.equal(await page.locator("#st-side").isHidden(), true);
		assert.equal(await page.locator("#st-out").isVisible(), true);
		await page.context().close();
		ok("a member with no role sees nothing");
	}

	// The president: 전체 first, 관리 with every tool; adds, dates, edits, deletes.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-main h1", { hasText: "전체" }).waitFor();
		assert.equal(await page.locator("#st-side button").first().innerText(), "전체");
		assert.deepEqual(await page.locator("#st-main .quiet-empty").allInnerTexts(), ["지금은 없어요", "이번 주 마감은 없어요"]); // no task yet
		const tools = await page.locator("#st-side .side-tools a").allInnerTexts();
		assert.deepEqual(tools, ["모집 관리", "회계", "리그 기록", "혜택 사용 기록"]);
		assert.equal(await page.locator("#st-side .side-label", { hasText: "관리" }).count(), 1);
		// A task for the match managers, with a date (president only).
		await page.locator("#st-side button", { hasText: "Match 매니저" }).click();
		await page.locator("#st-main h1", { hasText: "Match 매니저" }).waitFor();
		await area(page, "장비").locator(".head-add").click();
		await page.locator(".inline-add input:not([type=date])").fill("조끼·공 개수 확인");
		await page.locator(".inline-add .due-pick").fill("2099-01-20");
		await page.locator(".inline-add button", { hasText: "추가" }).click();
		await toastSays(page, "추가했어요");
		await area(page, "장비").locator(".task-title", { hasText: "조끼·공 개수 확인" }).waitFor();
		// A weekly one, then rename its title.
		await area(page, "경기·리그").locator(".head-add").click();
		await page.locator(".inline-add input:not([type=date])").fill("이번 주 경기 공지");
		await page.locator(".inline-add .rep-pick").selectOption("week");
		await page.locator(".inline-add button", { hasText: "추가" }).click();
		await toastSays(page, "매주 반복");
		await page.locator(".task-title", { hasText: "이번 주 경기 공지" }).locator(".rep-mark", { hasText: "매주" }).waitFor();
		await page.locator(".task-body", { hasText: "이번 주 경기 공지" }).click();
		await page.locator(".task-edit input[name=title]").fill("이번 주 경기 공지 올리기");
		await page.locator(".task-edit button").click();
		await toastSays(page, "저장했어요");
		await page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }).waitFor();
		// The club's shared links (president only), shown on every tab.
		await page.locator(".club-row .m-link").click();
		const row = page.locator(".cl-edit .opt-row").first();
		await row.locator("input").nth(0).fill("로고 원본");
		await row.locator("input").nth(1).fill("https://example.com/logo");
		await page.locator(".cl-edit .btn", { hasText: "저장" }).click();
		await page.locator(".club-row a.ho-link", { hasText: "로고 원본" }).waitFor();
		assert.equal(await page.locator(".club-row a.ho-link").getAttribute("target"), "_blank");
		await shot(page, "1-desk-president");
		assert.ok(await fits(page));
		await page.context().close();
		ok("president: tools, dates, repeating task, title, shared links");
	}

	// A match manager: their tab first; ticks the weekly task (next round appears), notes,
	// writes their handover; sees other roles read-only; no title/date/delete/links edit.
	{
		const page = await signedIn("ev@example.test", PHONE);
		await page.locator("#st-main h1", { hasText: "Match 매니저" }).waitFor();
		assert.equal(await page.locator("#st-side").isVisible(), false);
		assert.deepEqual(await page.locator("#st-mnav .mnav-more a").allInnerTexts(), ["모집 관리", "리그 기록"]);
		assert.equal(await page.locator(".club-row .m-link").count(), 0);
		const weekly = page.locator(".task", { has: page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }) });
		await weekly.locator(".check").click();
		await toastSays(page, "다음 회차");
		await page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }).nth(1).waitFor(); // the list is read again after the toast
		assert.equal(await page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }).count(), 2); // done one (kept this week) + next round
		await page.locator(".task--open .task-body, .task:not(.task--done) .task-body", { hasText: "조끼·공 개수 확인" }).first().click();
		assert.equal(await page.locator(".task-edit").count(), 0);
		assert.equal(await page.locator(".del-task").count(), 0);
		await page.locator(".panel .memo-add input").fill("장비 상자에 붙여 두기");
		await page.locator(".panel .memo-add button").click();
		await page.locator(".hist li", { hasText: "장비 상자에 붙여 두기" }).waitFor();
		// Handover note: write it.
		await page.locator("details.handover > summary").click();
		await page.locator(".ho-editbtn").click();
		await page.locator(".ho-edit textarea").fill("경기날 진행\n출결·기록, 장비");
		await page.locator(".ho-edit .opt-rows").first().locator("input").nth(0).fill("장비 목록");
		await page.locator(".ho-edit .opt-rows").first().locator("input").nth(1).fill("https://example.com/sheet");
		await page.locator(".ho-edit .btn", { hasText: "저장" }).click();
		await page.locator(".ho-what li", { hasText: "출결·기록, 장비" }).waitFor();
		await page.locator(".ho-links a", { hasText: "장비 목록" }).waitFor();
		assert.ok(await fits(page));
		await shot(page, "2-phone-match-manager");
		// Another role: read only.
		await page.locator("#st-mnav .chip", { hasText: "재무장" }).click();
		await page.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.equal(await page.locator(".head-add").count(), 0);
		assert.equal(await page.locator(".quiet-link").count(), 0);
		await page.locator("details.handover > summary").click();
		assert.equal(await page.locator(".ho-editbtn").count(), 0);
		await page.context().close();
		ok("match manager: own list on a phone, others read only");
	}

	// The treasurer sees the match manager's work and note, and 모집 관리 and 회계 under 관리.
	{
		const page = await signedIn("tr@example.test");
		await page.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.deepEqual(await page.locator("#st-side .side-tools a").allInnerTexts(), ["모집 관리", "회계"]);
		await page.locator("#st-side button", { hasText: "Match 매니저" }).click();
		await page.locator(".task-note", { hasText: "장비 상자에 붙여 두기" }).waitFor();
		assert.equal(await page.locator(".check:not([disabled])").count(), 0);
		await page.context().close();
		ok("treasurer: reads the match manager's list, ticks nothing there");
	}

	// The president deletes a task (two taps) and renames an area.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-main h1", { hasText: "전체" }).waitFor();
		await page.locator("#st-side button", { hasText: "Match 매니저" }).click();
		await page.locator(".task-body", { hasText: "조끼·공 개수 확인" }).click();
		await page.locator(".del-task").click();
		await page.locator(".del-task.armed").click();
		await toastSays(page, "삭제했어요");
		await page.locator(".task-title", { hasText: "조끼·공 개수 확인" }).waitFor({ state: "detached" });
		await area(page, "장비").locator(".h3-edit").click();
		await page.locator(".rename input").fill("장비 관리");
		await page.locator(".rename button", { hasText: "저장" }).click();
		await area(page, "장비 관리").waitFor();
		await page.context().close();
		ok("president: delete in two taps, rename an area");
	}

	// 회의: PR puts an item on the agenda with a question; the president plans the meeting and
	// gives TR a 회의 전 할 일; TR answers and marks it done from the TR tab; the president runs
	// the meeting (논의 내용, a decision that becomes Club's task), ends it, copies the summary;
	// the record shows under 지난 회의, read only for others.
	{
		const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
		const pr = await signedIn("pr@example.test");
		await pr.locator("#st-main h1", { hasText: "PR 매니저" }).waitFor();
		await pr.locator(".item-add input").fill("개강 회식");
		await pr.locator(".item-add .chip", { hasText: "의견 모으기" }).click();
		await pr.locator(".item-add .memo-add button").click();
		await toastSays(pr, "다음 회의에 올렸어요");
		await pr.locator(".my-item", { hasText: "개강 회식" }).waitFor();
		await pr.context().close();

		const page = await signedIn("h@example.test");
		await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
		await page.locator("#st-side button", { hasText: "회의" }).click();
		await page.locator("#st-main h1", { hasText: "다음 회의" }).waitFor();
		await page.locator(".date-edit").click();
		await page.locator('.date-form input[type="date"]').fill(today);
		await page.locator('.date-form input[type="time"]').fill("20:00");
		await page.locator(".date-form button", { hasText: "저장" }).click();
		await toastSays(page, "회의 날짜를 정했어요");
		await page.locator(".meet-head .sub", { hasText: "오후 8시" }).waitFor();
		await page.locator("#st-side button", { hasText: "재무장" }).click();
		await page.locator(".pre-add").click();
		await page.locator(".pre input").fill("1월 지출 한 장으로 정리해 오기");
		await page.locator(".pre .memo-add button", { hasText: "주기" }).click();
		await toastSays(page, "회의 전 할 일을 줬어요");
		await page.locator(".pre-t", { hasText: "1월 지출" }).waitFor();
		await page.context().close();

		const tr = await signedIn("tr@example.test", PHONE);
		await tr.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.equal(await tr.locator(".pre-list > li").count(), 2);
		await tr.locator(".pre-line", { hasText: "개강 회식" }).locator(".pre-act").click();
		await tr.locator(".pre .memo-add input").fill("고기집이요");
		await tr.locator(".pre .memo-add button").click();
		await toastSays(tr, "의견을 남겼어요");
		await tr.locator(".pre-line", { hasText: "1월 지출" }).locator(".pre-act", { hasText: "했어요" }).click();
		await toastSays(tr, "했어요");
		await tr.locator(".pre").waitFor({ state: "detached" });
		assert.ok(await fits(tr));
		await shot(tr, "3-phone-role-pre");
		await tr.context().close();

		const h = await signedIn("h@example.test");
		await h.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
		await h.locator("#st-main h1", { hasText: "전체" }).waitFor();
		await h.locator(".next-box .next-n").waitFor();
		await h.locator(".next-box").click();
		await h.locator(".m-row", { hasText: "개강 회식" }).click();
		await h.locator(".m-answers li", { hasText: "고기집이요" }).waitFor();
		await shot(h, "3-desk-meeting");
		await h.locator(".meet-head .btn", { hasText: "회의 시작" }).click();
		await toastSays(h, "회의를 시작했어요");
		await h.locator(".live-title", { hasText: "개강 회식" }).waitFor();
		await h.locator(".talk").fill("인원부터 알아야 해요");
		await h.locator('input[aria-label="결정한 것"]').fill("고기집, 1/31 저녁 7시");
		await h.locator(".memo-add button", { hasText: "추가" }).click();
		await h.locator(".decision .chip", { hasText: "Club 매니저" }).click();
		await toastSays(h, "Club 매니저 할 일로");
		await h.locator(".decs li", { hasText: "고기집, 1/31 저녁 7시" }).waitFor();
		// Changed on another device meanwhile: both are shown and nothing is overwritten unasked.
		const h2 = await signedIn("h@example.test");
		const otherSaved = await h2.evaluate(async () => {
			const item = (await (await fetch("/api/staff/board")).json()).agenda.find((x) => x.title === "개강 회식");
			const res = await fetch("/api/staff/agenda/talk", { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Staff": "1" }, body: JSON.stringify({ item: item.id, rev: item.rev, talk: "다른 기기에서 적은 것" }) });
			return res.status;
		});
		assert.equal(otherSaved, 200);
		await h2.context().close();
		await h.locator(".talk").fill("인원부터 알아야 해요. 30명쯤");
		await h.locator("h1.live-title").click(); // leaves the box: saved on top of the old version
		await h.locator(".talk-clash .talk-mine", { hasText: "30명쯤" }).waitFor();
		assert.equal(await h.locator(".talk").inputValue(), "다른 기기에서 적은 것");
		await h.locator(".talk-clash .m-link", { hasText: "여기서 적던 내용으로 바꾸기" }).click();
		await toastSays(h, "논의 내용을 저장했어요");
		await h.locator(".talk-clash").waitFor({ state: "detached" });
		assert.equal(await h.locator(".talk").inputValue(), "인원부터 알아야 해요. 30명쯤");
		await shot(h, "3-desk-live");
		await h.locator(".live-nav .btn", { hasText: "회의 끝내기" }).click();
		await h.locator(".live-nav .btn", { hasText: "한 번 더 누르면 끝나요" }).click();
		await toastSays(h, "지난 회의에 남겼어요");
		await h.locator("#st-main h1", { hasText: "회의 끝" }).waitFor();
		const d = new Date(`${today}T12:00:00Z`);
		const expected = `[KICKS 운영진 회의] ${d.getUTCMonth() + 1}/${d.getUTCDate()} (${"일월화수목금토"[d.getUTCDay()]})\n\n• 개강 회식: 고기집, 1/31 저녁 7시 (Club 매니저)`;
		assert.equal(await h.locator(".summary").innerText(), expected);
		await h.locator(".btn", { hasText: "요약 복사" }).click();
		await toastSays(h, "요약을 복사했어요");
		assert.equal(await h.evaluate(() => navigator.clipboard.readText()), expected);
		await h.locator(".btn", { hasText: "닫기" }).click();
		await h.locator("#st-main h1", { hasText: "다음 회의" }).waitFor();
		await h.locator(".meet-head .sub", { hasText: "날짜 미정" }).waitFor();
		await h.locator(".past-done > summary").click();
		await h.locator(".meet > summary").first().click();
		await h.locator(".pm-talk", { hasText: "인원부터" }).waitFor();
		// From the decision to the task it made; due today so 전체 lists it below.
		await h.locator(".decs .m-link", { hasText: "Club 매니저 할 일" }).click();
		await h.locator("#st-main h1", { hasText: "Club 매니저" }).waitFor();
		await h.locator(".task--open .task-title", { hasText: "고기집" }).locator(".rep-mark", { hasText: "회의" }).waitFor();
		await h.evaluate(async (due) => {
			const b = await (await fetch("/api/staff/board")).json();
			const t = b.tasks.find((x) => x.title.startsWith("고기집"));
			await fetch("/api/staff/task/edit", { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Staff": "1" }, body: JSON.stringify({ task: t.id, rev: t.rev, title: t.title, due }) });
		}, today);
		await h.context().close();

		const other = await signedIn("tr@example.test", PHONE);
		await other.locator("#st-mnav .chip", { hasText: "회의" }).click();
		await other.locator("#st-main h1", { hasText: "다음 회의" }).waitFor();
		assert.equal(await other.locator(".meet-head .btn").count(), 0);
		await other.locator(".past-done > summary").click();
		await other.locator(".meet > summary").first().click();
		await other.locator(".decs li", { hasText: "고기집" }).waitFor();
		assert.equal(await other.locator(".decs .memo-act").count(), 0);
		assert.ok(await fits(other));
		await shot(other, "4-phone-meeting");
		await other.context().close();
		ok("meeting: agenda, questions, 회의 전 할 일, the meeting, its record and summary");
	}

	// 전체: late work across roles, this week's, who still owes the meeting; a row opens its task. Nobody else has it.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-main h1", { hasText: "전체" }).waitFor();
		assert.deepEqual(await page.locator("#st-main .all-h").evaluateAll((l) => l.map((x) => x.firstChild.textContent.trim())), ["마감 지난 일", "이번 주 마감", "회의 전 답 안 한 사람"]);
		const lateRow = page.locator(".all-row", { hasText: "고기집" });
		await lateRow.waitFor();
		await shot(page, "5-desk-all");
		await lateRow.click();
		await page.locator("#st-main h1", { hasText: "Club 매니저" }).waitFor();
		await page.locator(".task--open .task-title", { hasText: "고기집" }).waitFor();
		await page.context().close();
		const phone = await signedIn("h@example.test", PHONE);
		await phone.locator("#st-main h1", { hasText: "전체" }).waitFor();
		assert.ok(await fits(phone));
		await shot(phone, "6-phone-all");
		await phone.context().close();
		const other = await signedIn("md@example.test");
		await other.locator("#st-main h1", { hasText: "경기운영팀장" }).waitFor();
		assert.equal(await other.locator("#st-side button, #st-mnav button", { hasText: "전체" }).count(), 0);
		await other.context().close();
		ok("전체: the president's overview; others don't have it");
	}

	// Who holds a role: small beside the role's name on its tab only, this semester's people; nobody = nothing.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-main h1", { hasText: "전체" }).waitFor();
		const roles = await page.evaluate(async () => (await (await fetch("/api/staff/board")).json()).roles);
		assert.equal(roles.length, 8);
		assert.ok(roles.some((r) => r.people.length) && roles.some((r) => !r.people.length));
		for (const r of roles) {
			const named = new RegExp(`^${r.name}`); // 부회장 has 회장 in it
			await page.locator("#st-side button", { hasText: named }).click();
			await page.locator(".role-head h1", { hasText: named }).waitFor();
			assert.deepEqual(await page.locator(".role-people").allInnerTexts(), r.people.length ? [r.people.map((p) => p.name).join(" · ")] : []);
			assert.match(await page.locator("#st-main .sub").first().innerText(), /^할 일 \d+$/);
			for (const p of r.people) assert.equal(await page.locator("#st-side", { hasText: p.name }).count(), 0);
		}
		await page.context().close();
		// Two people, and more than a phone's line holds: after the name on the same line, then under it.
		for (const [names, options, below] of [[["김하나", "이두리"], DESK, false], [["김하나", "이두리"], PHONE, false], [["김하나", "이두리", "박세나", "최네오", "정다섯", "강여섯", "조일곱"], PHONE, true]]) {
			const pr = await signedIn("pr@example.test", options);
			await pr.route("**/api/staff/board", async (route) => {
				const res = await route.fetch(), body = await res.json();
				body.roles.find((r) => r.code === "PR").people = names.map((name, i) => ({ id: `M_MADEUP${i}`, name }));
				await route.fulfill({ response: res, json: body });
			});
			await pr.reload();
			const held = pr.locator(".role-people", { hasText: names.join(" · ") });
			await held.waitFor();
			const at = await pr.evaluate(() => { const [h, p] = [".role-head h1", ".role-people"].map((s) => document.querySelector(s).getBoundingClientRect()); return { right: p.left - h.right, under: p.top - h.bottom }; });
			assert.ok(below ? at.under > -12 : at.right >= 8 && at.right <= 12 && at.under < 0, JSON.stringify(at));
			assert.ok(await fits(pr));
			await shot(pr, `role-people-${names.length}-${options === DESK ? "desk" : "phone"}`);
			await pr.context().close();
		}
		ok("who holds a role: beside its name, on the role tabs only");
	}

	// 투표: a staff member makes a choice poll and a time poll; others vote with a reason;
	// who picked what shows; the maker closes it; an ordinary member never reaches it.
	{
		const page = await signedIn("pr@example.test");
		await page.locator("#st-main h1", { hasText: "PR 매니저" }).waitFor();
		await page.locator("#st-side button", { hasText: "투표" }).click();
		await page.locator(".poll-make .btn").click();
		await page.locator(".pn-title").fill("개강 회식 어디로 갈까요?");
		const rows = page.locator(".poll-new .opt-row input");
		await rows.nth(0).fill("고기집");
		await rows.nth(1).fill("치킨집");
		assert.equal(await page.locator(".pn-check input").isChecked(), true);
		await page.locator(".poll-new .btn", { hasText: "만들기" }).click();
		await toastSays(page, "다음 회의 안건에도");
		await page.locator(".poll-row", { hasText: "개강 회식" }).waitFor();
		// A time poll, not on the agenda.
		await page.locator(".poll-make .btn").click();
		await page.locator(".pn-title").fill("인펄슨 미팅 시간");
		await page.locator(".poll-new .chip", { hasText: "시간 잡기" }).click();
		const t = page.locator(".poll-new .opt-row");
		await t.nth(0).locator('input[type="date"]').fill("2099-01-16");
		await t.nth(0).locator('input[type="time"]').fill("17:00");
		await t.nth(1).locator('input[type="date"]').fill("2099-01-15");
		await t.nth(1).locator('input[type="time"]').fill("19:00");
		await page.locator(".pn-check input").uncheck();
		await page.locator(".poll-new .btn", { hasText: "만들기" }).click();
		await toastSays(page, "투표를 만들었어요");
		await page.context().close();

		const tr = await signedIn("tr@example.test", PHONE);
		await tr.locator("#st-mnav .chip", { hasText: "투표" }).click();
		await tr.locator(".poll-row", { hasText: "개강 회식" }).click();
		await tr.locator(".opt", { hasText: "고기집" }).click();
		await toastSays(tr, "'고기집'에 투표했어요");
		await tr.locator(".poll-body .memo-add input").fill("자리 넉넉해요");
		await tr.locator(".poll-body .memo-add button").click();
		await toastSays(tr, "이유를 남겼어요");
		await tr.locator(".reasons li", { hasText: "자리 넉넉해요" }).waitFor();
		await tr.locator(".poll-row", { hasText: "인펄슨" }).click();
		await tr.locator(".opt", { hasText: "19:00" }).click();
		await tr.locator(".opt", { hasText: "17:00" }).click();
		await tr.locator(".opt--mine").nth(1).waitFor();
		assert.ok(await fits(tr));
		await shot(tr, "7-phone-polls");
		await tr.context().close();

		const back = await signedIn("pr@example.test");
		await back.locator("#st-side button", { hasText: "투표" }).click();
		await back.locator(".poll-row", { hasText: "개강 회식" }).click();
		await back.locator(".poll-who", { hasText: "Test TR" }).waitFor();
		assert.match(await back.locator(".poll-foot").first().innerText(), /1\/\d+명 투표 · 아직:/);
		await back.locator(".poll-foot .memo-act").click();
		await back.locator(".poll-foot .memo-act.armed").click();
		await toastSays(back, "투표를 마감했어요");
		await back.locator(".poll-row", { hasText: "결정: 고기집" }).waitFor();
		await shot(back, "8-desk-polls");
		await back.context().close();

		const md = await signedIn("md@example.test");
		await md.locator("#st-side button", { hasText: "투표" }).click();
		await md.locator(".poll-row", { hasText: "인펄슨" }).click();
		assert.equal(await md.locator(".poll-foot .memo-act").count(), 0); // not theirs to close
		await md.context().close();
		// The poll put on the agenda shows on the next meeting's agenda with its result.
		const h = await signedIn("h@example.test");
		await h.locator("#st-side button", { hasText: "회의" }).click();
		await h.locator(".m-row", { hasText: "개강 회식 어디로" }).locator(".m-side--done", { hasText: "결정됨: 고기집" }).waitFor();
		assert.equal(await h.locator(".m-row", { hasText: "인펄슨" }).count(), 0);
		await h.context().close();
		ok("polls: make, vote with a reason, see who picked what, close; on the agenda");
	}

	// 확정 사항: the meeting's decision and the closed poll are there; the president writes one in,
	// finds it, and takes it off; others read only.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-side button", { hasText: "확정 사항" }).click();
		await page.locator("#st-main h1", { hasText: "확정 사항" }).waitFor();
		await page.locator(".set-rows li", { hasText: "고기집, 1/31 저녁 7시" }).locator(".set-s", { hasText: "회의 · Club 매니저" }).waitFor();
		await page.locator(".set-rows li", { hasText: "개강 회식 어디로 갈까요? → 고기집" }).locator(".set-s", { hasText: "투표" }).waitFor();
		await page.locator(".set-tools .m-link", { hasText: "직접 적기" }).click();
		await page.locator('.set-add input[aria-label="정한 것"]').fill("회비는 학기당 $40");
		await page.locator(".set-add button", { hasText: "추가" }).click();
		await toastSays(page, "확정 사항에 넣었어요");
		const typed = page.locator(".set-rows li", { hasText: "회비는 학기당 $40" });
		await typed.locator(".set-s", { hasText: "직접 적음" }).waitFor();
		await page.locator(".set-tools input").fill("회비");
		assert.equal(await page.locator(".set-rows li:visible").count(), 1);
		await page.locator(".set-tools input").fill("없는말");
		await page.locator(".set-list + .hint, .hint", { hasText: "찾는 내용이 없어요" }).waitFor();
		await page.locator(".set-tools input").fill("");
		await shot(page, "9-desk-settled");
		await typed.locator(".memo-act").click();
		await typed.locator(".memo-act.armed").click();
		await toastSays(page, "지웠어요");
		await typed.waitFor({ state: "detached" });
		await page.context().close();
		const tr = await signedIn("tr@example.test", PHONE);
		await tr.locator("#st-mnav .chip", { hasText: "확정 사항" }).click();
		await tr.locator(".set-rows li", { hasText: "고기집, 1/31 저녁 7시" }).waitFor();
		assert.equal(await tr.locator(".set-tools .m-link").count(), 0);
		assert.ok(await fits(tr));
		await shot(tr, "10-phone-settled");
		await tr.context().close();
		ok("확정 사항: decisions, closed polls, written in by the president, searchable");
	}

	// 행사: the president makes an event from a template (each role gets its tasks) and a new
	// template; a role sees its tasks as a "행사" group; nobody else has the menu.
	{
		const day = new Date(Date.now() + 30 * 864e5);
		const on = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(day);
		const page = await signedIn("h@example.test");
		await page.locator("#st-side button", { hasText: "행사" }).click();
		await page.locator("#st-main h1", { hasText: "행사" }).waitFor();
		await page.locator(".ev .m-row", { hasText: "개강 행사" }).click();
		await page.locator(".tpl-items li").first().waitFor();
		await page.locator('.ev-make input[aria-label="행사 이름"]').fill("봄 개강 행사");
		await page.locator('.ev-make input[aria-label="행사 날짜"]').fill(on);
		await page.locator(".ev-make .btn", { hasText: "할 일 만들기" }).click();
		await toastSays(page, "할 일 7개를 만들었어요");
		await page.locator(".ev--open .m-row", { hasText: "봄 개강 행사" }).locator(".m-side", { hasText: "할 일 0/7" }).waitFor();
		assert.equal(await page.locator(".ev--open .ev-tasks li").count(), 7);
		await shot(page, "11-desk-events");
		// A new template.
		await page.locator(".quiet-link", { hasText: "새 템플릿" }).click();
		await page.locator('.tpl-edit input[aria-label="템플릿 이름"]').fill("MT");
		await page.locator('.tpl-edit select[aria-label="역할"]').selectOption({ label: "Club 매니저" });
		await page.locator('.tpl-edit input[aria-label="할 일"]').fill("숙소 예약");
		await page.locator('.tpl-edit input[aria-label="며칠"]').fill("30");
		await page.locator(".tpl-edit .btn", { hasText: "저장" }).click();
		await toastSays(page, "템플릿을 저장했어요");
		await page.locator(".ev--open .tpl-items li", { hasText: "숙소 예약" }).locator(".ev-d", { hasText: "30일 전" }).waitFor();
		await page.context().close();

		const pr = await signedIn("pr@example.test", PHONE);
		await pr.locator("#st-main h1", { hasText: "PR 매니저" }).waitFor();
		const group = pr.locator(".area", { has: pr.locator(".ev-tag") });
		await group.locator("h3", { hasText: "봄 개강 행사" }).waitFor();
		assert.equal(await group.locator(".task").count(), 2);
		assert.equal(await group.locator(".head-add").count(), 0);
		assert.equal(await pr.locator("#st-mnav .chip", { hasText: "행사" }).count(), 0);
		assert.ok(await fits(pr));
		await shot(pr, "12-phone-event-group");
		await pr.context().close();
		ok("행사: an event from a template makes each role's tasks; a new template; the group on a role tab");
	}

	// 관리 inside the staff page: the screen opens on the right with the menu kept, without the
	// site's header; it stays as it was while another screen is looked at; 리그 기록 fills a
	// phone's window with a way back.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-side .side-tools a", { hasText: "회계" }).click();
		const frame = page.locator('#st-tool iframe[data-href="/admin/finance/"]');
		await frame.waitFor();
		assert.equal(await page.locator("#st-main").isVisible(), false);
		assert.equal(await page.locator("#st-side").isVisible(), true);
		const inner = page.frameLocator('#st-tool iframe[data-href="/admin/finance/"]');
		await inner.locator("html[data-embed='staff']").waitFor({ state: "attached" });
		assert.equal(await inner.locator(".k-header").isVisible(), false);
		assert.equal(await inner.locator(".k-footer").isVisible(), false);
		const f = page.frame({ url: /\/admin\/finance\/$/ });
		await f.evaluate(() => { window.__kept = 1; });
		await page.locator("#st-side button", { hasText: "회의" }).click();
		await page.locator("#st-main h1", { hasText: "다음 회의" }).waitFor();
		assert.equal(await frame.isVisible(), false);
		await page.locator("#st-side .side-tools a", { hasText: "회계" }).click();
		assert.equal(await f.evaluate(() => window.__kept), 1); // the same screen, not loaded again
		// The board can't be read again: the kept screen stays hidden, a redraw meanwhile included.
		await page.locator("#st-side button", { hasText: "회의" }).click();
		await page.route("**/api/staff/board", (r) => r.abort());
		await page.locator("#st-side .side-tools a", { hasText: "회계" }).click();
		await page.locator(".tool-wait", { hasText: "열지 못했어요" }).waitFor();
		assert.equal(await frame.isVisible(), false);
		await page.unroute("**/api/staff/board");
		await page.locator("#st-side .side-tools a", { hasText: "회계" }).click();
		await frame.waitFor({ state: "visible" });
		assert.equal(await page.locator(".tool-wait").isVisible(), false);
		await page.locator("#st-side .side-tools a", { hasText: "모집 관리" }).click();
		await page.locator('#st-tool iframe[data-href="/admin/recruitment/"]').waitFor();
		await page.frameLocator('#st-tool iframe[data-href="/admin/recruitment/"]').locator("h1").first().waitFor();
		assert.equal(await frame.isVisible(), false);
		await shot(page, "13-desk-tool");
		// Someone else signed in from another tab: this tab starts over.
		await page.evaluate(() => { window.__before = 1; new BroadcastChannel("kicks-staff").postMessage({ member: "someone-else" }); });
		await page.waitForFunction(() => window.__before === undefined);
		await page.locator("#st-main h1").first().waitFor();
		assert.equal(await page.locator("#st-tool iframe").count(), 0);
		await page.locator("#st-side .side-tools a", { hasText: "회계" }).click();
		await frame.waitFor({ state: "visible" });
		// Signed out in another tab: this tab starts over and no admin screen stays.
		const other = await page.context().newPage();
		await other.goto(STAFF);
		await other.locator("#st-out").click();
		await page.locator("#st-in").waitFor({ state: "visible" });
		assert.equal(await page.locator("#st-tool iframe").count(), 0);
		await page.context().close();

		const tr = await signedIn("tr@example.test");
		await tr.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.deepEqual(await tr.locator("#st-side .side-tools a").allInnerTexts(), ["모집 관리", "회계"]);
		// /my/ in another tab: the same person there changes nothing here; someone else signing in there starts this tab over.
		const my = await tr.context().newPage();
		await tr.evaluate(() => { window.__before = 1; });
		const asked = tr.waitForResponse("**/api/auth/me");
		await my.goto(`${BASE}/my/`);
		await asked;
		await tr.waitForTimeout(300);
		assert.equal(await tr.evaluate(() => window.__before), 1);
		// Not known who it is now: out of sight until it is, and nothing starts over.
		// An older check's answer, late, doesn't bring it back.
		let first = true, late;
		const older = new Promise((r) => { late = r; });
		await tr.route("**/api/auth/me", async (route) => {
			if (!first) return route.abort();
			first = false;
			const response = await route.fetch();
			await older;
			await route.fulfill({ response });
		});
		const sent = tr.waitForRequest("**/api/auth/me");
		await my.reload();
		await sent;
		await my.reload();
		await tr.waitForFunction(() => document.body.style.visibility === "hidden");
		late();
		await tr.waitForTimeout(300);
		assert.equal(await tr.evaluate(() => document.body.style.visibility), "hidden");
		await tr.unroute("**/api/auth/me");
		await tr.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.equal(await tr.evaluate(() => window.__before), 1);
		// Someone else signs in while the board is still being read: the late answer isn't drawn.
		let release;
		const held = new Promise((r) => { release = r; });
		await tr.route("**/api/staff/board", async (route) => { const response = await route.fetch(); await held; await route.fulfill({ response }).catch(() => {}); });
		const reading = tr.waitForRequest("**/api/staff/board");
		await tr.reload();
		await reading;
		await my.goto(`${BASE}/auth/login?next=/my/`);
		await my.getByRole("link", { name: "new.member@example.test", exact: true }).click();
		release();
		await tr.locator("#st-in").waitFor({ state: "visible" });
		assert.equal(await tr.locator("#st-main h1", { hasText: "재무장" }).count(), 0);
		await tr.context().close();

		const mm = await signedIn("ev@example.test", PHONE);
		await mm.locator("#st-main h1", { hasText: "Match 매니저" }).waitFor();
		await mm.locator("#st-mnav .mnav-more a", { hasText: "리그 기록" }).click();
		await mm.locator('#st-tool iframe[data-href="/admin/"]').waitFor();
		assert.equal(await mm.locator(".st-top").isVisible(), false);
		assert.equal(await mm.locator("#st-mnav").isVisible(), false);
		await mm.locator(".tool-back b", { hasText: "리그 기록" }).waitFor();
		await mm.frameLocator('#st-tool iframe[data-href="/admin/"]').locator("h1").first().waitFor();
		assert.equal(await mm.locator(".k-footer").isVisible(), false);
		assert.ok(await fits(mm));
		await shot(mm, "14-phone-league-full");
		await mm.locator("#st-tool-back").click();
		await mm.locator("#st-main h1", { hasText: "Match 매니저" }).waitFor();
		assert.equal(await mm.locator(".st-top").isVisible(), true);
		await mm.context().close();
		ok("관리: admin screens open inside the page, kept while away; league full-screen on a phone");
	}

	assert.deepEqual(errors, [], "no page errors");
	assert.deepEqual(outside, [], "nothing outside 127.0.0.1");
	ok("no errors, nothing outside");
} finally {
	if (errors.length) console.error("page errors:", errors);
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
