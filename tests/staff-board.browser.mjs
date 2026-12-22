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
		await page.locator(".quiet-empty", { hasText: "첫 할 일이 생기면" }).waitFor(); // no task yet: no weeks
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
		assert.deepEqual(await page.locator("#st-mnav .mnav-more a").allInnerTexts(), ["리그 기록"]);
		assert.equal(await page.locator(".club-row .m-link").count(), 0);
		const weekly = page.locator(".task", { has: page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }) });
		await weekly.locator(".check").click();
		await toastSays(page, "다음 회차");
		assert.equal(await page.locator(".task-title", { hasText: "이번 주 경기 공지 올리기" }).count(), 2); // done one (kept this week) + next round
		await page.locator(".task--open .task-body, .task:not(.task--done) .task-body", { hasText: "조끼·공 개수 확인" }).first().click();
		assert.equal(await page.locator(".task-edit").count(), 0);
		assert.equal(await page.locator(".del-task").count(), 0);
		await page.locator(".memo-add input").fill("장비 상자에 붙여 두기");
		await page.locator(".memo-add button").click();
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

	// The treasurer sees the match manager's work and note, and only 회계 under 관리.
	{
		const page = await signedIn("tr@example.test");
		await page.locator("#st-main h1", { hasText: "재무장" }).waitFor();
		assert.deepEqual(await page.locator("#st-side .side-tools a").allInnerTexts(), ["회계"]);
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

	// 회의: the president writes a decision for PR (a task appears there) and one record only;
	// the summary copies in the agreed shape. Others read it, with no form.
	{
		const page = await signedIn("h@example.test");
		await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
		await page.locator("#st-side button", { hasText: "회의" }).click();
		await page.locator("#st-main h1", { hasText: "회의" }).waitFor();
		const form = page.locator(".dec-form");
		await form.locator('input[aria-label="회의 날짜"]').fill("2027-01-14");
		await form.locator('input[aria-label="안건"]').fill("개강 회식");
		await form.locator('input[aria-label="정한 것"]').fill("고기집, 1/31 저녁 7시");
		await form.locator(".role-pick .chip", { hasText: "Club 매니저" }).click();
		// Due today, so 전체 lists it under this week below.
		await form.locator('input[aria-label^="마감일"]').fill(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date()));
		await form.locator(".btn", { hasText: "남기기" }).click();
		await toastSays(page, "Club 매니저 할 일로");
		await page.locator(".decs li", { hasText: "고기집, 1/31 저녁 7시" }).waitFor();
		const form2 = page.locator(".dec-form");
		await form2.locator('input[aria-label="회의 날짜"]').fill("2027-01-14");
		await form2.locator('input[aria-label="안건"]').fill("포스터 인쇄비");
		await form2.locator('input[aria-label="정한 것"]').fill("$30까지 동아리 돈");
		await form2.locator(".role-pick .chip", { hasText: "기록만" }).click();
		await form2.locator(".btn", { hasText: "남기기" }).click();
		await toastSays(page, "기록했어요");
		await page.locator(".decs li", { hasText: "$30까지" }).waitFor();
		await page.locator(".copy-sum").first().click();
		await toastSays(page, "요약을 복사했어요");
		const copied = await page.evaluate(() => navigator.clipboard.readText());
		assert.equal(copied, "[KICKS 운영진 회의] 1/14 (목)\n\n• 개강 회식: 고기집, 1/31 저녁 7시 (Club 매니저)\n• 포스터 인쇄비: $30까지 동아리 돈");
		await shot(page, "3-desk-meeting");
		// From the decision to the task it made.
		await page.locator(".decs .m-link", { hasText: "Club 매니저 할 일" }).click();
		await page.locator("#st-main h1", { hasText: "Club 매니저" }).waitFor();
		await page.locator(".task--open .task-title", { hasText: "고기집" }).locator(".rep-mark", { hasText: "회의" }).waitFor();
		await page.context().close();
		const other = await signedIn("tr@example.test", PHONE);
		await other.locator("#st-mnav .chip", { hasText: "회의" }).click();
		await other.locator(".decs li", { hasText: "고기집" }).waitFor();
		assert.equal(await other.locator(".dec-form").count(), 0);
		assert.equal(await other.locator(".decs .memo-act").count(), 0);
		assert.ok(await fits(other));
		await shot(other, "4-phone-meeting");
		await other.context().close();
		ok("meeting: decisions become tasks, summary copies, others read only");
	}

	// 전체: late work across roles, this week's, the numbers; a row opens its task. Nobody else has it.
	{
		const page = await signedIn("h@example.test");
		await page.locator("#st-main h1", { hasText: "전체" }).waitFor();
		assert.equal(await page.locator(".trial tbody tr").count(), 1); // only weeks since the first task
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
		assert.equal(await other.locator("#st-side button", { hasText: "전체" }).count(), 0);
		await other.context().close();
		ok("전체: the president's overview and numbers; others don't have it");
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
		ok("polls: make, vote with a reason, see who picked what, close");
	}

	assert.deepEqual(errors, [], "no page errors");
	assert.deepEqual(outside, [], "nothing outside 127.0.0.1");
	ok("no errors, nothing outside");
} finally {
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
