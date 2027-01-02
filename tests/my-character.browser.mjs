// 내 캐릭터 만들기 on My KICKS (/my/#character) end to end on this computer: astro dev on
// 127.0.0.1:4321 behind the local recruitment Worker (127.0.0.1:8798), wrangler's local D1 and
// the made-up people of d1/local_members.mjs.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/my-character.browser.mjs
//
// Starts d1/recruit_dev.mjs itself; the local test database is wiped before and after.
// SHOTS=<folder> also saves screenshots there.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { checkLocalOnly, RECRUIT_TARGET } from "../d1/local_guard.mjs";
import { KINDS, FIRST, STARTS } from "../src/lib/character/parts.js";
import { KITS, WEAR, isVest } from "../src/lib/character/outfit.js";
import { FIRST_MANAGER, MANAGER_KINDS } from "../src/lib/character/manager.js";
import { PAST } from "../src/lib/past-managers.js";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const BASE = "http://127.0.0.1:8798", MY = `${BASE}/my/`, SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };
for (const url of ["http://127.0.0.1:4321/", MY]) if (await up(url)) { console.error("stop the other local server first"); process.exit(1); }
const reset = () => execFileSync(process.execPath, ["d1/recruit_dev.mjs", "reset"], { stdio: "ignore" });
reset();
const dev = spawn(process.execPath, ["d1/recruit_dev.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
const ok = (name) => console.log(`ok - ${name}`);
const errors = [], outside = [];
let browser;

async function open(options = {}) {
	const context = await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR", reducedMotion: "reduce", ...options });
	await context.route("**/*", (route) => {
		const url = route.request().url();
		if (/^(https?|wss?):\/\/127\.0\.0\.1(:\d+)?\//.test(url)) return route.continue();
		outside.push(url);
		return route.abort();
	});
	context.setDefaultTimeout(8000);
	// astro dev's own toolbar sits over the bottom of the page; the built site has none.
	await context.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
		const style = document.createElement("style");
		style.textContent = "astro-dev-toolbar { display: none !important; }";
		document.head.append(style);
	}));
	const page = await context.newPage();
	page.on("pageerror", (e) => errors.push(String(e)));
	page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
	await page.goto(MY);
	return page;
}
const signIn = async (page, account) => {
	await page.locator('[data-state="signed_out"]').waitFor();
	await page.locator('[data-state]:visible a[href^="/auth/login"]').first().click();
	await page.getByRole("link", { name: account, exact: true }).click();
	await page.waitForURL(/\/my\//);
	await page.locator('[data-state="member"]').waitFor();
};
async function signedIn(account, options) {
	const page = await open(options);
	await signIn(page, account);
	await page.locator('[data-pane="home"] > *').first().waitFor();
	return page;
}
const shot = async (page, name, fullPage = false) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); };
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
/** What a canvas shows, as a short text: the same picture gives the same one; "" while nothing is drawn in its middle. */
const drawn = (page, sel) => page.locator(sel).evaluate((c) => {
	const { data } = c.width && c.height ? c.getContext("2d").getImageData(0, 0, c.width, c.height) : { data: [] };
	let hash = 7;
	for (const v of data) hash = (Math.imul(hash, 31) + v) | 0;
	return data[(c.width * (c.height >> 1) + (c.width >> 1)) * 4 + 3] ? `${c.width}x${c.height}:${hash}` : "";
});
/** Until the drawing at `sel` is there, and not `was`. */
async function newly(page, sel, was = "") {
	// Read twice the same: the browser may hand out a just painted canvas a shade differently the first time.
	for (let i = 0, last = ""; i < 100; i++) { const d = await drawn(page, sel); if (d && d !== was && d === last) return d; last = d; await page.waitForTimeout(50); }
	throw new Error(`${sel}: the drawing didn't change`);
}
const maker = async (page) => {
	await page.locator(".my-face-btn").click();
	await page.locator(".mk").waitFor();
	return newly(page, ".mk-bust");
};
const TABS = KINDS.filter((k) => k.id !== "dye"), DYES = KINDS.find((k) => k.id === "dye").items, FACE = TABS.map((k) => k.id); // the hair colours are above the hair
/** Opens a tab, in its group first (얼굴 | 옷; an original has only the second, without the switch). */
const kindTab = async (page, id) => {
	const group = page.locator(`.mk-groups input[value="${FACE.includes(id) ? "face" : "wear"}"]`);
	if (await group.isVisible() && !await group.isChecked()) await group.check();
	await page.locator(`#mk-tab-${id}`).click();
};
const dye = (page, code) => page.locator(`.mk-dyes input[value="${code}"]`).check();
const choose = (page, id, code) => page.locator(`.mk-grid[data-kind="${id}"] input[value="${code}"]`).check();
const stored = (page) => page.evaluate(() => fetch("/api/my/character").then((r) => r.json()));
const say = (page) => page.locator(".mk-say p");
/** What anyone reads on the player list: the made-up players' characters, by their page's address (d1/recruit_local_worker.mjs). */
const publicly = async () => Object.fromEntries([...(await (await fetch(`${BASE}/players/`)).text()).matchAll(/ data-character="([^"]+)" data-look="([^"]+)"/g)]
	.map(([, id, look]) => [id, JSON.parse(look.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)))]));

try {
	for (let i = 0; i < 240 && !(await up(MY) && await up(`${BASE}/api/auth/join`)); i++) await new Promise((r) => setTimeout(r, 500));
	browser = await chromium.launch({ channel: "chrome", headless: true });

	const page = await signedIn("m2@example.test");
	assert.match(await page.locator(".my-face-btn").innerText(), /내 캐릭터 만들기/);
	assert.equal(await page.locator(".my-face canvas").count(), 0, "none made yet");
	assert.equal((await stored(page)).look, null);
	await shot(page, "1-home-none");
	let face = await maker(page);
	assert.match(page.url(), /#character$/);
	assert.equal(await page.locator(".my-tabs").isVisible(), false, "a phone gives it the whole screen");
	assert.deepEqual(await page.locator(".mk-tabs button").allInnerTexts(), TABS.map((k) => k.ko));
	assert.equal(await page.locator(".mk-sides").count(), 0, "no original: nothing about one on the page");
	assert.match(await page.locator(".mk-head p").innerText(), /^저장하면 선수 페이지에도 보여요\.$/, "said before anyone saves");
	const before0 = await publicly(); // the made-up member with an original, only
	assert.deepEqual(Object.values(before0).map((c) => c.drawing), ["1"], "nothing of theirs is public before a save");
	assert.ok(await fits(page));
	await shot(page, "2-face");
	ok("home: the way in; the screen opens on a phone");

	// Every part of every kind can be picked, and picking one changes the character.
	let picks = 0;
	for (const kind of TABS) {
		await kindTab(page, kind.id);
		await page.locator(`.mk-grid[data-kind="${kind.id}"]`).waitFor();
		assert.deepEqual((await page.locator(".mk-grid b").allInnerTexts()).map((x) => x.trim()), kind.items.map((i) => i[2]), kind.id);
		assert.equal(await page.locator(".mk-grid input:checked").inputValue(), FIRST[kind.id]);
		for (const [code] of kind.items) {
			if (code === FIRST[kind.id]) continue;
			await choose(page, kind.id, code);
			face = await newly(page, ".mk-bust", face);
			picks++;
		}
		await choose(page, kind.id, FIRST[kind.id]);
		face = await newly(page, ".mk-bust", face);
		assert.ok(await fits(page), kind.id);
		if (SHOTS) { await page.waitForTimeout(300); await shot(page, `3-${kind.id}`, true); }
	}
	assert.equal(picks, TABS.reduce((n, k) => n + k.items.length - 1, 0));
	// The hair colours, above the hair and nowhere else.
	assert.equal(await page.locator(".mk-dyes").isVisible(), false);
	await kindTab(page, "hair");
	assert.deepEqual((await page.locator(".mk-dyes b").allInnerTexts()).map((x) => x.trim()), DYES.map((i) => i[2]));
	const colours = new Set([await newly(page, ".mk-bust")]);
	for (const [code] of DYES.slice(1)) { await dye(page, code); colours.add(await newly(page, ".mk-bust", [...colours].at(-1))); await shot(page, `3-hair-${code}`); }
	assert.equal(colours.size, DYES.length);
	assert.match(await page.locator("#mk-now").innerText(), /머리 색 밝은 금발/);
	await dye(page, "black"); await newly(page, ".mk-bust", [...colours].at(-1));
	assert.ok(await fits(page));
	ok("hair colours: five, each its own picture");
	// Three characters to start from, in the head of the screen; the one on screen is marked.
	const starts = page.locator(".mk-starts button"), pressed = () => starts.evaluateAll((all) => all.map((b) => b.getAttribute("aria-pressed")));
	assert.deepEqual([await starts.count(), await pressed()], [3, ["true", "false", "false"]]);
	const three = new Set();
	for (let i = 0; i < 3; i++) three.add(await newly(page, `.mk-starts button:nth-of-type(${i + 1}) canvas`));
	assert.equal(three.size, 3);
	for (const i of [1, 2]) {
		await starts.nth(i).click();
		assert.equal((await pressed()).indexOf("true"), i);
		for (const kind of ["face", "eye", "mouth"]) { await kindTab(page, kind); assert.equal(await page.locator(".mk-grid input:checked").inputValue(), STARTS[i][kind]); }
		await newly(page, ".mk-bust"); await shot(page, `3-start-${i}`);
	}
	await page.getByRole("button", { name: "되돌리기" }).click(); // back to the one before
	assert.equal((await pressed()).indexOf("true"), 1);
	await starts.first().click();
	assert.equal((await pressed()).indexOf("true"), 0);
	ok("three characters to start from");
	// The outfit: the same; the number is typed; no armband for someone who isn't a captain.
	await page.locator('.mk-groups input[value="wear"]').check();
	assert.deepEqual(await page.locator(".mk-tabs button").allInnerTexts(), [...WEAR.map((k) => k.ko), "등번호"]);
	let worn = 0;
	for (const kind of WEAR) {
		await kindTab(page, kind.id);
		await page.locator(`.mk-grid[data-kind="${kind.id}"]`).waitFor();
		face = await newly(page, ".mk-bust");
		assert.deepEqual((await page.locator(".mk-grid b").allInnerTexts()).map((x) => x.trim()), kind.items.map((i) => i[2]), kind.id);
		assert.equal(await page.locator(".mk-grid input:checked").inputValue(), FIRST[kind.id]);
		for (const [code] of kind.items) {
			if (code === FIRST[kind.id]) continue;
			await choose(page, kind.id, code);
			face = await newly(page, ".mk-bust", face);
			worn++;
		}
		await choose(page, kind.id, FIRST[kind.id]);
		await newly(page, ".mk-bust", face);
		await shot(page, `3-${kind.id}`);
		assert.ok(await fits(page), kind.id);
	}
	assert.equal(worn, WEAR.reduce((n, k) => n + k.items.length - 1, 0));
	// The uniform is their team's, said so and not offered.
	assert.match(await page.locator(".mk-team").innerText(), /^레드 폭스 유니폼을 입고 있어요\. 팀이 바뀌면 옷도 바뀌어요\.$/);
	assert.equal(await page.getByRole("tab", { name: "유니폼" }).count(), 0);
	assert.match(await page.locator("#mk-now").innerText(), /버건디 유니폼/);
	await kindTab(page, "number");
	const number = page.locator("#mk-number"), none = page.getByRole("button", { name: "번호 없음" });
	assert.deepEqual([await number.inputValue(), await none.getAttribute("aria-pressed"), await page.locator(".mk-grid").isVisible()], ["", "true", false]);
	face = await newly(page, ".mk-bust");
	const blank = face;
	for (const [typed, kept, said] of [["7", "7", "7"], ["0", "0", "0"], ["07", "07", "7"], ["a1", "1", "1"], ["23", "23", "23"]]) {
		await number.fill(""); await number.pressSequentially(typed);
		face = await newly(page, ".mk-bust", typed === "07" ? "" : face);
		assert.equal(await number.inputValue(), kept, typed);
		assert.match(await page.locator("#mk-now").innerText(), new RegExp(`등번호 ${said}$`));
	}
	assert.equal(await none.getAttribute("aria-pressed"), "false");
	await number.pressSequentially("4"); assert.equal(await number.inputValue(), "23", "two digits at most");
	await none.click();
	for (let i = 0; i < 40 && await drawn(page, ".mk-bust") !== blank; i++) await page.waitForTimeout(50);
	assert.deepEqual([await number.inputValue(), await drawn(page, ".mk-bust")], ["", blank]);
	await number.fill("23");
	await shot(page, "3-number");
	assert.match(await page.locator(".mk-where").innerText(), /상의와 바지에 들어가요/);
	// Each group opens on the tab it was left on.
	await kindTab(page, "boots");
	await page.locator('.mk-groups input[value="face"]').check(); await page.locator("#mk-tab-mouth[aria-selected=true]").waitFor();
	await page.locator('.mk-groups input[value="wear"]').check(); await page.locator("#mk-tab-boots[aria-selected=true]").waitFor();
	// The tabs by keyboard: around the end and back.
	await page.locator("#mk-tab-boots").press("ArrowLeft"); await page.locator("#mk-tab-socks[aria-selected=true]:focus").waitFor();
	await page.locator("#mk-tab-socks").press("ArrowLeft"); await page.locator("#mk-tab-number[aria-selected=true]:focus").waitFor();
	assert.equal(await number.inputValue(), "23");
	ok(`the outfit: ${worn} other pieces picked one by one, a number typed, the team's uniform, no armband`);
	await kindTab(page, "glasses"); await choose(page, "glasses", "horn-1"); await kindTab(page, "hair"); await choose(page, "hair", "curly"); await dye(page, "ash"); await kindTab(page, "brow");
	assert.equal(await page.locator(".mk-note").isVisible(), true, "hair that hides the eyebrows: said, and shown without it");
	await shot(page, "3-brow-note");
	await kindTab(page, "skin"); await choose(page, "skin", "5");
	face = await newly(page, ".mk-bust", face);
	await shot(page, "4-skin");
	ok(`the face: all ${TABS.length} kinds, ${picks} other parts picked one by one, each changes the character`);

	// Not saved yet: leaving asks, and "leave anyway" goes back to nothing made.
	await page.locator(".mk-back").click();
	assert.match(await say(page).innerText(), /아직 저장하지 않았어요/);
	assert.equal(await page.locator(".mk").isVisible(), true, "still here");
	// The phone's Back button asks as well; pressed again, it leaves, and the look is still there on coming back.
	await page.locator('.mk-grid input[value="4"]').check(); await page.locator('.mk-grid input[value="5"]').check();
	assert.equal(await page.locator(".mk-say").isVisible(), false);
	await page.goBack();
	await say(page).filter({ hasText: "아직 저장하지 않았어요" }).waitFor();
	assert.match(page.url(), /#character$/);
	await page.goBack();
	await page.locator(".my-face-btn").waitFor();
	assert.doesNotMatch(page.url(), /#/);
	await maker(page);
	assert.equal(await page.locator(".mk-grid input:checked").inputValue(), "5", "kept until the page is closed");
	await page.locator(".mk-back").click();
	await shot(page, "5-leave");

	// Surprise me and Start over can be undone.
	const mine = { ...FIRST, glasses: "horn-1", hair: "curly", dye: "ash", skin: "5", number: 23 };
	const before = await newly(page, ".mk-bust");
	await page.getByRole("button", { name: "처음으로" }).click();
	await newly(page, ".mk-bust", before);
	await page.getByRole("button", { name: "되돌리기" }).click();
	for (let i = 0; i < 40 && await drawn(page, ".mk-bust") !== before; i++) await page.waitForTimeout(50);
	assert.equal(await drawn(page, ".mk-bust"), before, "undone");
	await page.getByRole("button", { name: "무작위로" }).click();
	await newly(page, ".mk-bust", before);
	assert.match(await page.locator("#mk-now").innerText(), /버건디 유니폼.*등번호 23$/, "the number stays theirs, and the uniform their team's");
	await page.getByRole("button", { name: "되돌리기" }).click();

	// Back from another tab: the same person's unsaved look is still there.
	const again = page.waitForResponse("**/api/my/character");
	await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await again;
	await page.locator(".mk").waitFor();
	await page.waitForTimeout(200);
	assert.equal(await page.locator(".mk-grid input:checked").inputValue(), "5", "what was picked stays");
	// Also when it can't be read that time.
	await page.route("**/api/my/character", (route) => route.fulfill({ status: 503, json: { ok: false } }));
	const lost = page.waitForResponse("**/api/my/character");
	await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await lost;
	await page.waitForTimeout(300);
	assert.equal(await page.locator(".mk-grid input:checked").inputValue(), "5", "a failed read takes nothing away");
	await page.unroute("**/api/my/character");
	ok("unsaved: leaving asks, undo works, coming back to the tab keeps it");

	// Saving: a failure says so and can be tried again; then it is kept, and home shows it.
	await page.route("**/api/my/character/save", (route) => route.fulfill({ status: 503, json: { ok: false, code: "unavailable" } }));
	await page.locator(".mk-btn.is-main").click();
	await say(page).filter({ hasText: "처리하지 못했어요" }).waitFor();
	assert.equal((await stored(page)).look, null);
	await page.unroute("**/api/my/character/save");
	await page.locator(".mk-say button").click();
	await say(page).filter({ hasText: "저장했어요" }).waitFor();
	assert.match(await page.locator(".mk-btn.is-main").innerText(), /저장됨/);
	assert.deepEqual((await stored(page)).look, mine);
	assert.equal(await page.locator(".mk-starts").isVisible(), false, "nothing to start from once there is one");
	await shot(page, "6-saved");
	assert.match(await say(page).innerText(), /이제 선수 페이지에도 보여요/);
	const { [Object.keys(before0)[0]]: untouched, ...added } = await publicly(), [slug] = Object.keys(added);
	assert.deepEqual([added, untouched], [{ [slug]: mine }, Object.values(before0)[0]], "public at once, and only theirs");
	// Their player page, to someone who isn't signed in.
	const visitor = await browser.newContext({ viewport: { width: 375, height: 760 }, locale: "ko-KR" });
	await visitor.route("**/*", (route) => (route.request().url().startsWith("http://127.0.0.1") ? route.continue() : route.abort()));
	const theirPage = await visitor.newPage();
	await theirPage.goto(`${BASE}/players/${slug}/`);
	await theirPage.locator(".pp-slot:visible canvas").waitFor();
	const onPage = await newly(theirPage, ".pp-slot:visible canvas");
	await shot(theirPage, "6-player-page");
	await page.locator(".mk-say button").click(); // 홈으로
	await page.locator(".my-face canvas").waitFor();
	const small = await newly(page, ".my-face canvas");
	assert.match(await page.locator(".my-face-btn").innerText(), /내 캐릭터 바꾸기/);
	assert.equal(await page.locator(".my-tabs").isVisible(), true);
	await shot(page, "7-home");
	await page.reload();
	await page.locator(".my-face canvas").waitFor();
	assert.equal(await newly(page, ".my-face canvas"), small, "the same after a reload");
	ok("saved: a failed try says so, then kept; home shows it, also after a reload");

	// The phone's Back button leaves the screen, not the page.
	await maker(page);
	await page.goBack();
	await page.locator(".my-face-btn").waitFor();
	assert.equal(new URL(page.url()).pathname, "/my/");
	await maker(page);
	assert.match(await page.locator(".mk-btn.is-main").innerText(), /저장됨/, "opens on what was saved");
	assert.equal(await page.evaluate(() => Object.keys(localStorage).concat(Object.keys(sessionStorage)).filter((k) => /my|char|mk/i.test(k)).length), 0, "nothing kept in the browser");

	// Left while the save is still on its way: home shows it once it is in; one that fails says so there.
	let letGo;
	const held = () => new Promise((r) => { letGo = r; });
	const wait = async (path, end, p = page) => { const on = held(); await p.route(path, async (route) => { await on; await end(route); }); };
	await kindTab(page, "hair"); await choose(page, "hair", "short");
	await wait("**/api/my/character/save", (route) => route.continue());
	await page.locator(".mk-btn.is-main").click();
	await page.locator(".mk-back").click();
	const old = await newly(page, ".my-face canvas");
	letGo();
	await newly(page, ".my-face canvas", old);
	await page.unroute("**/api/my/character/save");
	// Another save: on the player's page the next time it is loaded.
	await theirPage.reload();
	await theirPage.locator(".pp-slot:visible canvas").waitFor();
	await newly(theirPage, ".pp-slot:visible canvas", onPage);
	await visitor.close();
	await maker(page);
	await kindTab(page, "hair"); await choose(page, "hair", "curly");
	await wait("**/api/my/character/save", (route) => route.fulfill({ status: 503, json: { ok: false } }));
	await page.locator(".mk-btn.is-main").click();
	await page.locator(".mk-back").click();
	await page.locator(".my-face-btn").waitFor();
	letGo();
	await page.locator("[data-app-error]").filter({ hasText: "캐릭터가 바뀌지 않았어요" }).waitFor();
	await page.unroute("**/api/my/character/save");
	await maker(page);
	assert.equal(await page.locator("[data-app-error]").isVisible(), false);
	await page.locator(".mk-btn.is-main").click();
	await say(page).filter({ hasText: "저장했어요" }).waitFor();
	assert.deepEqual((await stored(page)).look, mine);
	// The character can't be read: the menu stays, so there is a way out, and the rest of the page works.
	const bare = await page.context().newPage();
	await bare.route("**/api/my/character", (route) => route.fulfill({ status: 503, json: { ok: false } }));
	await bare.goto(`${MY}#character`);
	await bare.getByText("내 캐릭터를 불러오지 못했어요").waitFor();
	await bare.locator('.my-tabs [data-tab="home"]').click();
	await bare.locator('[data-pane="home"] > *').first().waitFor();
	await bare.close();
	ok("leaving before the answer, a character that can't be read: home and the menu still right");

	// Someone else signs in in another tab: this one never shows or saves the last person's look.
	// (This one is a browser without the signal between tabs, so it only finds out when it asks.)
	await page.addInitScript(() => { delete window.BroadcastChannel; });
	await page.reload(); // still at #character
	await newly(page, ".mk-bust");
	await kindTab(page, "eye"); await choose(page, "eye", "happy");
	const second = await page.context().newPage(), beside = await page.context().newPage();
	for (const p of [second, beside]) { await p.goto(MY); await p.locator(".my-face canvas").waitFor(); }
	await second.locator(".my-out[data-out]").click();
	await beside.locator('[data-state="signed_out"]').waitFor(); // the window beside it knows at once
	assert.equal(await beside.locator(".my-face canvas").isVisible(), false);
	await signIn(second, "m4@example.test"); // a member who isn't a player
	await beside.locator("[data-name]").filter({ hasText: "민신입" }).waitFor();
	await beside.locator(".my-face-btn").waitFor();
	assert.equal(await beside.locator(".my-face canvas").count(), 0, "the new person's screen, by itself");
	await beside.close();
	assert.match(await second.locator(".my-face-btn").innerText(), /내 캐릭터 만들기/, "their own: none yet, and no player link needed");
	// A tab left on the last person's home: with the new person's answers late or lost, nothing of the last one's shows.
	const third = await page.context().newPage();
	await third.goto(MY);
	await third.locator(".my-face-btn").waitFor();
	const wrong = "0123456789abcdef";
	await third.route("**/api/my/character", (route) => route.fulfill({ json: { ok: true, key: wrong, uniform: { kit: "white", vest: null, team: null }, look: { ...FIRST, hair: "wolf" } } }));
	await third.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await third.locator("[data-app-error]").filter({ hasText: "불러오지 못했어요" }).waitFor();
	assert.equal(await third.locator(".my-face-btn").count(), 0, "two people's answers are never drawn together");
	await third.unroute("**/api/my/character");
	await third.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await third.locator(".my-face-btn").waitFor();
	assert.equal(await third.locator(".my-face canvas").count(), 0);
	await third.close();
	const refused = page.waitForResponse("**/api/my/character/save");
	await page.locator(".mk-btn.is-main").click();
	assert.equal((await refused).status(), 409);
	await page.locator("[data-name]").filter({ hasText: "민신입" }).waitFor({ state: "attached" });
	await page.locator(".mk").waitFor();
	await page.locator("#mk-tab-face[aria-selected=true]").waitFor();
	assert.equal((await stored(second)).look, null, "not saved as theirs");
	assert.match(await page.locator(".mk-head p").innerText(), /선수와 연결된 뒤부터/, "not linked to a player: said so");
	await kindTab(page, "eye");
	assert.equal(await page.locator(".mk-grid input:checked").inputValue(), FIRST.eye, "the last person's look is gone");
	ok("another account in another tab: the old look is neither saved as theirs nor shown");

	// Theirs, saved with nothing changed; deleting takes two taps.
	await page.locator(".mk-btn.is-main").click();
	await say(page).filter({ hasText: "저장했어요" }).waitFor();
	assert.deepEqual((await stored(page)).look, { ...FIRST });
	assert.equal(await say(page).innerText(), "저장했어요.");
	assert.deepEqual(Object.keys(await publicly()).sort(), [...Object.keys(before0), slug].sort(), "saved, but not public without a player link");
	await page.locator(".mk-del").click();
	assert.match(await page.locator(".mk-del").innerText(), /한 번 더/);
	assert.deepEqual((await stored(page)).look, { ...FIRST }, "one tap deletes nothing");
	await page.locator(".mk-del").click();
	await say(page).filter({ hasText: "지웠어요" }).waitFor();
	assert.equal((await stored(page)).look, null);
	// Something picked while a delete is on its way stays on screen.
	await page.locator(".mk-btn.is-main").click();
	await kindTab(page, "hair"); await choose(page, "hair", "short");
	await page.locator(".mk-btn.is-main").click();
	await say(page).filter({ hasText: "저장했어요" }).waitFor();
	await wait("**/api/my/character/remove", (route) => route.continue());
	await page.locator(".mk-del").click(); await page.locator(".mk-del").click();
	await choose(page, "hair", "blunt");
	letGo();
	await say(page).filter({ hasText: "지웠어요" }).waitFor();
	assert.equal(await page.locator(".mk-grid input:checked").inputValue(), "blunt");
	await page.locator(".mk-back").click();
	await page.locator(".mk-say button").click(); // leave anyway
	assert.equal(await page.locator(".my-face canvas").count(), 0);
	await second.close();
	const back = await signedIn("m2@example.test");
	assert.deepEqual((await stored(back)).look, mine, "the first member's is untouched");
	ok("deleting: two taps, only their own");

	// A captain gets the armband too; the server refuses it to anyone else.
	const cap = await signedIn("m1@example.test");
	await maker(cap);
	await kindTab(cap, "band");
	assert.deepEqual([await cap.locator(".mk-tabs button").last().innerText(), await cap.locator(".mk-grid input:checked").inputValue()], ["완장", "off"]);
	const without = await newly(cap, ".mk-bust"), whole = await newly(cap, ".mk-full");
	await choose(cap, "band", "on");
	await newly(cap, ".mk-bust", without);
	assert.match(await cap.locator("#mk-now").innerText(), /파란 조끼 5번, .*유니폼 등번호 없음, 주장 완장 있음$/);
	await cap.locator(".mk-btn.is-main").click();
	await say(cap).filter({ hasText: "저장했어요" }).waitFor();
	const { key: capKey, look: led, armband, uniform } = await stored(cap);
	assert.deepEqual([led, armband], [{ ...FIRST, band: true }, true]);
	assert.deepEqual(uniform, { kit: "vest-blue", vest: 5, team: "블루 웨이브" });
	await shot(cap, "9-captain");
	// Their team wears a vest with a number of its own: the picked one is only for a uniform, and shown on one here.
	await kindTab(cap, "number");
	assert.match(await cap.locator(".mk-where").innerText(), /지금 입은 조끼의 번호는 정해져 있어요/);
	assert.match(await cap.locator(".mk-team").innerText(), /^블루 웨이브 조끼를 입고 있어요/);
	const plain = await newly(cap, ".mk-bust"), vest = await newly(cap, ".mk-full");
	await cap.locator("#mk-number").fill("10");
	await newly(cap, ".mk-bust", plain);
	assert.equal(await drawn(cap, ".mk-full"), vest, "the vest's number stays");
	await shot(cap, "9-vest-number");
	await cap.getByRole("button", { name: "번호 없음" }).click(); await kindTab(cap, "band");
	// A captain no more while the screen is open: the tab goes, and undoing something doesn't bring the armband back.
	const main1 = cap.locator(".mk-btn.is-main");
	await cap.getByRole("button", { name: "처음으로" }).click();
	await main1.filter({ hasText: /저장$/ }).waitFor();
	await cap.route("**/api/my/character", (route) => route.fulfill({ json: { ok: true, key: capKey, uniform, look: { ...FIRST }, armband: false } }));
	const told = cap.waitForResponse("**/api/my/character");
	await cap.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await told;
	await cap.locator("#mk-tab-band").waitFor({ state: "detached" });
	await cap.getByRole("button", { name: "되돌리기" }).click();
	await main1.filter({ hasText: "저장됨" }).waitFor();
	assert.equal(await newly(cap, ".mk-full"), whole);
	await cap.unroute("**/api/my/character");
	await cap.context().close();
	const refusal = await back.evaluate(async () => {
		const { key, look, armband } = await (await fetch("/api/my/character")).json();
		const r = await fetch("/api/my/character/save", { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-My": "1" }, body: JSON.stringify({ key, look: { ...look, band: true } }) });
		return [armband, r.status, (await r.json()).code];
	});
	assert.deepEqual(refusal, [false, 409, "not_yours"]);
	assert.deepEqual((await stored(back)).look, mine);
	ok("the armband: a captain's to pick, refused to anyone else");

	// A member with a hand-drawn original: on home from the start; what it wears; the parts beside it.
	const theirs = await signedIn("m3@example.test"), side = (v) => theirs.locator(`.mk-sides input[value="${v}"]`), main = theirs.locator(".mk-btn.is-main");
	const drawnAs = (x = {}) => ({ drawing: "1", shown: true, socks: "white", boots: "lines", ears: "silver", number: 7, band: true, ...x });
	const wears = async () => { const { look, original } = await stored(theirs); return [look, original]; }, wear = async (id, code, p = theirs) => { await kindTab(p, id); await choose(p, id, code); }, on = () => theirs.locator(".mk-grid input:checked").inputValue();
	const kept = () => say(theirs).filter({ hasText: "저장했어요" }).waitFor();
	assert.deepEqual(await wears(), [null, drawnAs()]);
	const homeWhite = await newly(theirs, ".my-face canvas");
	await shot(theirs, "10-original-home");
	let now = await maker(theirs);
	assert.deepEqual([await side("original").isChecked(), await on()], [true, "white"]);
	assert.deepEqual(await theirs.locator(".mk-tabs button").allInnerTexts(), [...WEAR.map((k) => k.ko), "등번호", "완장"], "only what is worn");
	assert.equal(await theirs.locator(".mk-groups").isVisible() || await theirs.locator(".mk-del").isVisible() || await theirs.getByRole("button", { name: "무작위로" }).isVisible(), false, "the parts' buttons are away");
	assert.match(await main.innerText(), /저장됨/);
	for (const c of await theirs.locator(".mk-grid canvas").all()) await c.evaluate(async (x) => { for (let i = 0; i < 100 && x.width === 300; i++) await new Promise((r) => setTimeout(r, 50)); });
	await shot(theirs, "11-original", true);
	const full = new Set([await newly(theirs, ".mk-full")]);
	const step = async (id, code) => {
		const was = await drawn(theirs, ".mk-full");
		await wear(id, code);
		full.add(await newly(theirs, ".mk-full", was));
		assert.equal(await on(), code);
		assert.ok(await fits(theirs));
		await shot(theirs, `12-${id}-${code}`);
	};
	for (const [id, code] of [["band", "off"], ["ears", "none"], ["ears", "gold"], ["boots", "volt"], ["socks", "navy"]]) await step(id, code);
	await kindTab(theirs, "number");
	assert.equal(await theirs.locator("#mk-number").inputValue(), "7", "the drawing's own number to start with");
	now = await newly(theirs, ".mk-bust");
	await theirs.locator("#mk-number").fill("10"); await newly(theirs, ".mk-bust", now);
	assert.equal(full.size, 6, "each piece changes it");
	await shot(theirs, "12-number-10");
	assert.match(await theirs.locator("#mk-now").innerText(), /원본, 노란 조끼 5번, 양말 남색.*축구화 형광 연두, 귀걸이 금색, 유니폼 등번호 10, 주장 완장 없음/);
	await theirs.locator(".mk-back").click();
	assert.match(await say(theirs).innerText(), /아직 저장하지 않았어요/);
	await main.click(); await kept();
	const red = drawnAs({ socks: "navy", boots: "volt", ears: "gold", number: 10, band: false });
	assert.deepEqual(await wears(), [null, red]);
	await theirs.locator(".mk-say button").click();
	const homeRed = await newly(theirs, ".my-face canvas", homeWhite);
	await shot(theirs, "13-original-home-changed");
	await theirs.reload();
	await theirs.locator(".my-face canvas").waitFor();
	assert.equal(await newly(theirs, ".my-face canvas"), homeRed, "the same after a reload");
	// The parts: a look of their own, shown once saved; what the original wears stays, and the other way round.
	now = await maker(theirs);
	await side("parts").check();
	now = await newly(theirs, ".mk-bust", now);
	assert.deepEqual([await theirs.locator(".mk-groups").isVisible(), await theirs.locator(".mk-tabs button").count(), await on()], [true, 5, "white"], "the same tab, with what the parts wear");
	await kindTab(theirs, "face"); await newly(theirs, ".mk-bust", now);
	await shot(theirs, "14-parts");
	now = await drawn(theirs, ".mk-bust");
	await kindTab(theirs, "hair"); await choose(theirs, "hair", "curly");
	await newly(theirs, ".mk-bust", now);
	// Looking at the other side and back loses nothing.
	await side("original").check(); assert.match(await main.innerText(), /저장됨/, "nothing to save on this side"); assert.equal(await on(), "navy");
	await side("parts").check(); await kindTab(theirs, "hair"); assert.equal(await on(), "curly");
	await main.click(); await kept();
	const curly = { ...FIRST, hair: "curly" };
	assert.deepEqual(await wears(), [curly, { ...red, shown: false }]);
	await theirs.locator(".mk-say button").click();
	await newly(theirs, ".my-face canvas", homeRed);
	await shot(theirs, "15-parts-home");
	await maker(theirs);
	assert.equal(await side("parts").isChecked(), true, "opens on the one that is shown");
	await side("original").check(); await main.click(); await kept();
	assert.deepEqual(await wears(), [curly, red]);
	// A save that failed while the other side was opened: trying again saves the one that failed.
	await wear("socks", "blue");
	await wait("**/api/my/character/save", (route) => route.fulfill({ status: 503, json: { ok: false } }), theirs);
	await main.click(); await side("parts").check(); letGo();
	await say(theirs).filter({ hasText: "처리하지 못했어요" }).waitFor();
	await theirs.unroute("**/api/my/character/save");
	await theirs.locator(".mk-say button").click(); await kept();
	assert.equal(await side("original").isChecked(), true);
	assert.deepEqual(await wears(), [curly, { ...red, socks: "blue" }]);
	// Something else picked before the answer: kept on screen, and not called saved.
	await wear("socks", "black");
	await wait("**/api/my/character/save", (route) => route.continue(), theirs);
	await main.click(); await wear("socks", "navy"); letGo();
	await main.filter({ hasText: /저장$/ }).waitFor();
	await theirs.unroute("**/api/my/character/save");
	assert.equal(await theirs.locator(".mk-say").isVisible(), false);
	assert.deepEqual([await on(), (await wears())[1].socks], ["navy", "black"]);
	await wear("socks", "black"); // nothing left unsaved on this side: what comes next is the other device's
	// Deleting the parts while they are the ones shown leaves the original, as it was last changed: here, on another device.
	await side("parts").check(); await main.click(); await kept();
	assert.equal((await wears())[1].shown, false);
	const phone = await signedIn("m3@example.test");
	await maker(phone);
	await phone.locator('.mk-sides input[value="original"]').check(); await wear("socks", "navy", phone);
	await phone.locator(".mk-btn.is-main").click(); await say(phone).filter({ hasText: "저장했어요" }).waitFor();
	await phone.locator('.mk-sides input[value="parts"]').check(); await phone.locator(".mk-btn.is-main").click(); await say(phone).filter({ hasText: "저장했어요" }).waitFor();
	await phone.context().close();
	assert.deepEqual(await wears(), [curly, { ...red, shown: false }]);
	// The page reads everything again while the delete is on its way.
	await wait("**/api/my/character/remove", (route) => route.continue(), theirs);
	await theirs.locator(".mk-del").click(); await theirs.locator(".mk-del").click();
	const reread = theirs.waitForResponse("**/api/my/character");
	await theirs.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await reread; await theirs.waitForTimeout(300);
	letGo();
	await say(theirs).filter({ hasText: "지웠어요. 이제 원본이 보여요." }).waitFor();
	assert.equal(await side("original").isChecked(), true);
	assert.deepEqual(await wears(), [null, red]);
	await kindTab(theirs, "socks");
	await theirs.waitForFunction(() => document.querySelector('.mk-grid input[value="navy"]').checked);
	await theirs.locator(".mk-back").click();
	assert.equal(await newly(theirs, ".my-face canvas"), homeRed);
	// Someone else on the same browser: no switch, nothing of the original.
	await maker(theirs);
	await theirs.locator(".mk-back").click();
	await theirs.locator(".my-out[data-out]").click();
	await signIn(theirs, "m4@example.test");
	await theirs.locator(".my-face-btn").waitFor();
	assert.equal(await theirs.locator(".my-face canvas").count(), 0);
	const next = await stored(theirs);
	assert.deepEqual(["original" in next, next.armband], [false, false]);
	await maker(theirs);
	assert.equal(await theirs.locator(".mk-sides").count(), 0);
	assert.deepEqual(await theirs.locator(".mk-tabs button").allInnerTexts(), TABS.map((k) => k.ko));
	await kindTab(theirs, "socks");
	assert.deepEqual([await on(), await theirs.locator(".mk-tabs button").count()], ["white", 4], "their own first clothes, no armband");
	await theirs.context().close();
	// Every uniform and vest a team can have, on the original and on the parts: each a picture of its own.
	const dressed = await open(), dressing = new Set();
	let as = {};
	await dressed.route("**/api/my/character", async (route) => { const res = await route.fetch(), body = await res.json(); await route.fulfill({ response: res, json: { ...body, uniform: as } }); });
	as = { kit: "white", vest: null, team: null };
	await signIn(dressed, "m3@example.test");
	// One vest twice, with another number: the number given is what makes the difference.
	const outfits = [...Object.keys(KITS).map((kit) => [kit, isVest(kit) ? 12 : null]), ["vest-blue", 5]];
	for (const [kit, vest] of outfits) {
		as = { kit, vest, team: "하나" };
		await dressed.goto(`${MY}?${kit}${vest ?? ""}`); await maker(dressed);
		for (const v of ["original", "parts"]) {
			await dressed.locator(`.mk-sides input[value="${v}"]`).check();
			await dressed.waitForTimeout(150);
			dressing.add(await newly(dressed, ".mk-full"));
			await shot(dressed, `12-${v}-${kit}${vest === 5 ? "-5" : ""}`);
		}
	}
	assert.equal(dressing.size, 2 * outfits.length);
	await dressed.context().close();
	const big = await signedIn("m3@example.test", { viewport: { width: 1280, height: 860 }, locale: "en-US" });
	await maker(big);
	await big.waitForTimeout(500);
	await shot(big, "16-original-desktop");
	for (const [width, height] of [[320, 568], [768, 1024], [740, 360]]) { await big.setViewportSize({ width, height }); await big.waitForTimeout(300); assert.ok(await fits(big), `original at ${width}`); await shot(big, `17-original-${width}`); }
	await big.context().close();
	ok("the original: only for its own member; what it wears, the parts kept beside it, whichever was saved last on home");

	// An attendance answer whose reading back is still on its way when someone else signs in: never on their screen.
	const early = await signedIn("m2@example.test");
	await early.evaluate(() => { location.hash = "match"; });
	await early.locator('[data-pane="match"] > *').first().waitFor();
	let late, held1 = 0;
	const done = new Promise((r) => { late = r; });
	await early.route("**/api/my/match", async (route) => {
		if (held1++) return route.continue();
		const old = await route.fetch(); // read as the first member
		await done;
		await route.fulfill({ response: old });
	});
	await early.locator('[data-pane="match"] .my-rsvp button').first().click();
	while (!held1) await early.waitForTimeout(50);
	const other = await early.context().newPage();
	await other.goto(MY);
	await other.locator(".my-face canvas").waitFor();
	await other.locator(".my-out[data-out]").click();
	await signIn(other, "m4@example.test");
	await early.locator("[data-name]").filter({ hasText: "민신입" }).waitFor({ state: "attached" });
	await other.locator('.my-tabs [data-tab="match"]').click();
	await other.locator('[data-pane="match"] > *').first().waitFor();
	const own = await other.locator('[data-pane="match"]').innerText();
	late();
	await early.waitForTimeout(500);
	assert.equal(await early.locator('[data-pane="match"]').innerText(), own, "only the second member's match day");
	await early.context().close();
	ok("two windows side by side: a sign-out shows in both, and a late answer never lands on the next person's screen");

	// The manager: for someone on the staff. One who isn't a player starts with it; every part can be picked.
	const staff = await signedIn("pr@example.test"), turn = (v, p = staff) => p.locator(`.mk-sides input[value="${v}"]`), keepIt = (p = staff) => p.locator(".mk-btn.is-main");
	// The hair and eye colours are above the hair and the eyes.
	const ABOVE = { dye: "hair", iris: "eye" }, WORN_ON = ["headband", "ears", "prop", "shirt"], choices = (id) => (ABOVE[id] ? `.mk-dyes:has([name="mk-mgr-${id}"])` : `.mk-grid[data-kind="mgr-${id}"]`);
	const part = async (id, code, p = staff) => { await p.locator(`.mk-groups input[value="${WORN_ON.includes(id) ? "wear" : "face"}"]`).check(); await p.locator(`#mk-tab-mgr-${ABOVE[id] ?? id}`).click(); if (code) await p.locator(`${choices(id)} input[value="${code}"]`).check(); };
	const said = (text, p = staff) => say(p).filter({ hasText: text }).waitFor(), both3 = async (p = staff) => { const { look, manager } = await stored(p); return [look, manager]; };
	assert.deepEqual(await both3(), [null, { look: null, shown: false }]);
	let m = await maker(staff);
	assert.deepEqual([await turn("manager").isChecked(), await staff.locator(".mk-sides").innerText(), await staff.locator(".mk-starts").isVisible()], [true, "선수\n매니저", false]);
	assert.deepEqual(await staff.locator(".mk-tabs button").allInnerTexts(), MANAGER_KINDS.filter((k) => !ABOVE[k.id] && !WORN_ON.includes(k.id)).map((k) => k.ko));
	const asNew = await staff.locator("#mk-now").innerText();
	let tried = 0;
	for (const kind of MANAGER_KINDS) {
		await part(kind.id);
		await staff.locator(choices(kind.id)).waitFor();
		assert.deepEqual((await staff.locator(`${choices(kind.id)} b`).allInnerTexts()).map((x) => x.trim()), kind.items.map((i) => i[2]), kind.id);
		assert.equal(await staff.locator(`${choices(kind.id)} input:checked`).inputValue(), FIRST_MANAGER[kind.id]);
		m = await newly(staff, ".mk-bust");
		const seen = new Set([m]);
		for (const [code] of kind.items) if (code !== FIRST_MANAGER[kind.id]) { await part(kind.id, code); m = await newly(staff, ".mk-bust", m); seen.add(m); tried++; await shot(staff, `18-mgr-${kind.id}-${code}`); }
		assert.equal(seen.size, kind.items.length, `${kind.id}: each its own picture`);
		const small = new Set(), swatches = ABOVE[kind.id] || kind.id === "skin"; // a round colour each, or a small drawing
		for (let i = 1; i <= kind.items.length; i++) small.add(await (swatches ? staff.locator(`${choices(kind.id)} label:nth-of-type(${i}) i`).getAttribute("style") : newly(staff, `.mk-grid label:nth-of-type(${i}) canvas`)));
		assert.equal(small.size, kind.items.length, `${kind.id}: each its own small picture`);
		await shot(staff, `18-mgr-${kind.id}`, true);
		await part(kind.id, FIRST_MANAGER[kind.id]); m = await newly(staff, ".mk-bust", m);
		assert.ok(await fits(staff), kind.id);
	}
	assert.equal(tried, MANAGER_KINDS.reduce((n, k) => n + k.items.length - 1, 0));
	// Smiling eyes are two lines: no eye colour to pick.
	await part("eye", "smile"); assert.equal(await staff.locator(choices("iris")).isVisible(), false); assert.doesNotMatch(await staff.locator("#mk-now").innerText(), /눈동자/); await part("eye", "default"); assert.match(await staff.locator("#mk-now").innerText(), /눈동자 색 브라운/); assert.equal(await staff.locator(choices("iris")).isVisible(), true);
	// A pin takes the place of a headband.
	await part("headband", "navy"); await part("headband", "pin-heart"); assert.equal(await staff.locator(`${choices("headband")} input:checked`).count(), 1); await part("headband", "none");
	m = await newly(staff, ".mk-bust");
	// Not saved yet: leaving asks. Surprise me, and the way back.
	await part("hair", "bun"); await part("headband", "hearts"); m = await newly(staff, ".mk-bust", m);
	await staff.locator(".mk-back").click(); await said("아직 저장하지 않았어요");
	await staff.getByRole("button", { name: "무작위로" }).click(); await newly(staff, ".mk-bust", m);
	await staff.getByRole("button", { name: "되돌리기" }).click();
	assert.match(await staff.locator("#mk-now").innerText(), /^지금 캐릭터: 매니저, 얼굴형 계란형, 피부색 3번, 머리 하이 번, 머리 색 블랙, .*머리띠·핀 KICKS 하트 응원, 귀걸이 없음, 소품 없음, 유니폼 검정$/);
	// Saved: there after a reload, by the greeting and when it is opened again; public nowhere, without a player link.
	const MORE = { skin: "5", dye: "ash-beige", iris: "light-brown", blush: "strong", glasses: "gold", ears: "heart", prop: "camera", hair: "half-up", face: "round" }, queen = { ...FIRST_MANAGER, hair: "bun", headband: "hearts", ...MORE };
	for (const [id, code] of Object.entries(MORE)) await part(id, code);
	// The face last: the coloured hair around it has to follow (looked at again below, drawn from nothing).
	const changedTo = m = await newly(staff, ".mk-bust"); await shot(staff, "18-mgr-more");
	await keepIt().click(); await said("저장했어요");
	assert.deepEqual(await both3(), [null, { look: queen, shown: true }]);
	await staff.locator(".mk-back").click();
	const greeting = await newly(staff, ".my-face canvas");
	await shot(staff, "19-mgr-home");
	await staff.reload(); await staff.locator(".my-face canvas").waitFor();
	assert.equal(await newly(staff, ".my-face canvas"), greeting, "the same after a reload");
	assert.equal(await maker(staff), changedTo, "drawn from nothing, the same as after all those changes");
	assert.deepEqual([await turn("manager").isChecked(), await keepIt().innerText()], [true, "저장됨"]);
	await part("hair"); assert.equal(await staff.locator(".mk-grid input:checked").inputValue(), "half-up");
	// The colours by keyboard: the one moved to is picked and keeps the focus. A colour alone counts as a change.
	const words = () => staff.locator("#mk-now").innerText(), queenly = await words();
	for (const [id, from, to] of [["dye", "ash-beige", "burgundy"], ["iris", "light-brown", "black"]]) {
		await part(id); await staff.locator(`${choices(id)} input[value="${from}"]`).focus(); await staff.keyboard.press("ArrowRight");
		assert.deepEqual(await staff.evaluate(() => [document.activeElement.name, document.activeElement.value, document.activeElement.checked]), [`mk-mgr-${id}`, to, true]);
		assert.equal(await keepIt().innerText(), "저장"); await staff.locator(".mk-back").click(); await said("아직 저장하지 않았어요");
		await part(id, from); assert.deepEqual([await keepIt().innerText(), await words()], ["저장됨", queenly]);
	}
	// Start over puts every part back, and can be undone.
	await staff.getByRole("button", { name: "처음으로" }).click();
	assert.equal(await words(), asNew);
	await staff.getByRole("button", { name: "되돌리기" }).click();
	assert.deepEqual([await keepIt().innerText(), await words()], ["저장됨", queenly]);
	assert.deepEqual(Object.keys(await publicly()).length, 3, "on no player's page");
	assert.match(await staff.locator(".mk-head p").innerText(), /^저장하면 선수 페이지에도 보여요/, "a manager is on the list at once");
	// The player's character beside it: whichever was saved last is the one shown, and each stays as it was.
	await turn("parts").check(); assert.match(await staff.locator(".mk-starts").innerText(), /여기서 시작해요/);
	assert.deepEqual(await staff.locator(".mk-tabs button").allInnerTexts(), TABS.map((k) => k.ko));
	await kindTab(staff, "hair"); await choose(staff, "hair", "wolf"); await keepIt().click(); await said("저장했어요");
	assert.deepEqual(await both3(), [{ ...FIRST, hair: "wolf" }, { look: queen, shown: false }]);
	await staff.locator(".mk-say button").click(); await newly(staff, ".my-face canvas", greeting);
	await maker(staff); assert.equal(await turn("parts").isChecked(), true);
	await turn("manager").check(); assert.match(await keepIt().innerText(), /^저장$/, "shown again only once saved");
	await keepIt().click(); await said("저장했어요");
	assert.deepEqual(await both3(), [{ ...FIRST, hair: "wolf" }, { look: queen, shown: true }]);
	// A delete that failed while the other side was opened: trying again is still about the manager.
	await wait("**/api/my/character/remove", (route) => route.fulfill({ status: 503, json: { ok: false } }), staff);
	await staff.locator(".mk-del").click(); await staff.locator(".mk-del").click(); await turn("parts").check(); letGo();
	await said("처리하지 못했어요"); await staff.unroute("**/api/my/character/remove");
	await staff.locator(".mk-say button").click(); await said("매니저 캐릭터를 지웠어요");
	assert.deepEqual(await both3(), [{ ...FIRST, hair: "wolf" }, { look: null, shown: false }], "never the player's");
	await turn("manager").check(); for (const [id, code] of Object.entries({ hair: "bun", headband: "hearts", ...MORE })) await part(id, code);
	await keepIt().click(); await said("저장했어요");
	assert.deepEqual((await both3())[1], { look: queen, shown: true });
	// Deleting it: two taps, and the player's character is the one shown.
	assert.match(await staff.locator(".mk-del").innerText(), /매니저 캐릭터 지우기/);
	await staff.locator(".mk-del").click(); await staff.locator(".mk-del").click(); await said("매니저 캐릭터를 지웠어요");
	assert.deepEqual(await both3(), [{ ...FIRST, hair: "wolf" }, { look: null, shown: false }]);
	assert.equal(await turn("parts").isChecked(), true);
	await staff.context().close();
	ok(`the manager: ${tried} other parts picked one by one, each its own picture; saved, reopened, beside the player's, deleted`);

	// A staff member who is a player too: on the player list and their own page, whole; not in the Hall of Fame.
	const head = await signedIn("h@example.test");
	assert.equal(await head.evaluate(async () => {
		const at = "/api/members/admin/", { members, lastLink } = await (await fetch(`${at}members`)).json(), one = members.find((x) => x.name === "Test EV");
		return (await (await fetch(`${at}player/link`, { method: "POST", headers: { "Content-Type": "application/json", "X-Kicks-Members-Admin": "1" }, body: JSON.stringify({ memberId: one.memberId, name: one.name, playerId: "P912", lastLink }) })).json()).status;
	}), "linked");
	await head.context().close();
	const plays = await signedIn("ev@example.test"), known = Object.keys(await publicly());
	await maker(plays);
	assert.equal(await turn("parts", plays).isChecked(), true, "a player starts with the player's");
	await turn("manager", plays).check();
	const tall = [["ponytail", "squirrel", "white", { prop: "bottle", skin: "6", dye: "blond" }], ["bun", "balls", "burgundy", { prop: "board", ears: "silver" }], ["half-up", "hearts", "blue", { prop: "camera", dye: "choco", skin: "1" }], ["low-ponytail", "pin-daisy", "black", { prop: "staff", glasses: "horn", dye: "burgundy" }]], onList = new Set(), onTheirs = new Set();
	const visit = await open({ deviceScaleFactor: 2 }), wideVisit = await open({ viewport: { width: 1280, height: 900 } });
	for (const p of [visit, wideVisit]) await p.context().route("**/*", (route) => (route.request().url().startsWith("http://127.0.0.1") ? route.continue() : route.abort())); // the public pages ask for the visit counter
	for (const [hair, headband, shirt, more] of tall) {
		await part("hair", hair, plays); await part("headband", headband, plays); await part("shirt", shirt, plays);
		const rest = { skin: "3", dye: "black", glasses: "none", ears: "none", ...more };
		for (const [id, code] of Object.entries(rest)) await part(id, code, plays);
		await keepIt(plays).click(); await plays.waitForFunction(() => document.querySelector(".mk-btn.is-main").innerText === "저장됨");
		const now = await publicly(), [id] = Object.keys(now).filter((x) => !known.includes(x));
		assert.deepEqual(now[id], { ...FIRST_MANAGER, hair, headband, shirt, ...rest });
		for (const [p, size] of [[visit, "phone"], [wideVisit, "desktop"]]) {
			await p.goto(`${BASE}/players/`);
			const mine = p.locator(`[data-character="${id}"]:visible`); await mine.scrollIntoViewIfNeeded(); await mine.locator("canvas").waitFor();
			onList.add(await newly(p, `[data-character="${id}"]:visible canvas`)); await shot(p, `20-list-${hair}-${size}`);
			await p.goto(`${BASE}/players/${id}/`); await p.locator(".pp-slot:visible canvas").waitFor();
			onTheirs.add(await newly(p, ".pp-slot:visible canvas")); await shot(p, `20-page-${hair}-${size}`);
			assert.ok(await fits(p));
		}
		assert.doesNotMatch(await (await fetch(`${BASE}/hall-of-fame/`)).text(), /headband/);
	}
	assert.ok(onList.size >= tall.length && onTheirs.size >= tall.length);
	// The managers' row: SP27 can be picked before its squads are in; the page itself still opens on the squads there are.
	for (const [p, size] of [[visit, "phone"], [wideVisit, "desktop"]]) {
		await p.goto(`${BASE}/players/`);
		const row = p.locator("[data-managers]:visible");
		// FA26's, by hand (past-managers.json): in both of its leagues, in no count of players.
		for (const league of ["FA26-L1", "FA26-L2"]) {
			await p.locator(`[data-league-button="${league}"]`).click(); await row.waitFor();
			assert.deepEqual([await row.locator("li").count(), await row.locator("[data-count]").innerText()], [PAST.length, `${PAST.length}명`]);
			assert.deepEqual(await row.locator(".pl-name").allInnerTexts(), PAST.map((x) => x.name)); assert.match(await row.innerText(), /이벤트 매니저/);
			assert.ok(await fits(p)); await row.scrollIntoViewIfNeeded(); await shot(p, `22-${league}-${size}`);
		}
		await p.goto(`${BASE}/players/`);
		await p.locator("[data-season-select]").selectOption({ label: "SP27" }); await p.waitForURL(/league=SP27-L1/);
		await row.waitFor();
		assert.match(await p.locator("[data-league-panel]:visible").innerText(), /선수 명단은 아직 나오지 않았어요/);
		const names = await row.locator(".pl-name").allInnerTexts(), card = row.locator("li").filter({ hasText: "Test EV" });
		assert.ok(names.includes("Test PR") && !names.includes("Test H") && !names.includes("Test TR"), names.join());
		assert.equal(await row.locator("[data-count]").innerText(), `${names.length}명`);
		assert.match(await card.innerText(), /Match 매니저/i);
		await card.locator("canvas").waitFor(); await p.waitForTimeout(300); await shot(p, `22-managers-${size}`);
		await card.locator("button").click(); await p.locator("dialog[open] canvas").waitFor(); await newly(p, "dialog[open] canvas");
		assert.match(await p.locator("dialog[open]").innerText(), /Test EV/); await shot(p, `22-manager-open-${size}`);
		await p.keyboard.press("Escape"); assert.equal(await p.locator("dialog[open]").count(), 0);
		await card.locator("button").press("Enter"); await p.locator(".pl-big-close").click(); assert.equal(await p.locator("dialog[open]").count(), 0);
		assert.equal(await row.locator("li").filter({ hasText: "Test PR" }).locator("canvas").count(), 1, "without one of the manager's: the player's they saved");
		assert.ok(await fits(p));
		await p.locator("[data-season-select]").selectOption({ label: "FA26" }); await p.waitForURL((u) => !u.search);
		assert.equal(await p.locator("[data-league-button]:visible").count(), 2);
	}
	for (const p of [plays, visit, wideVisit]) await p.context().close();
	const deskStaff = await signedIn("pr@example.test", { viewport: { width: 1280, height: 860 }, locale: "en-US" });
	await maker(deskStaff); await turn("manager", deskStaff).check();
	for (const kind of MANAGER_KINDS) { await part(kind.id, null, deskStaff); assert.deepEqual((await deskStaff.locator(`${choices(kind.id)} b`).allInnerTexts()).map((x) => x.trim()), kind.items.map((i) => i[1]), kind.id); await deskStaff.waitForTimeout(300); await shot(deskStaff, `21-desktop-${kind.id}`, true); }
	for (const [width, height] of [[320, 568], [768, 1024], [740, 360]]) { await deskStaff.setViewportSize({ width, height }); await deskStaff.waitForTimeout(300); assert.ok(await fits(deskStaff), `manager at ${width}`); await shot(deskStaff, `21-${width}`); }
	await deskStaff.context().close();
	ok("the manager on the player list and the player's page, phone and desktop; the managers' row; not in the Hall of Fame");

	// Desktop and English; the address opens it directly; small phones and tablets fit.
	const wide = await signedIn("m2@example.test", { viewport: { width: 1280, height: 860 }, locale: "en-US" });
	await wide.goto(`${MY}#character`);
	await wide.locator(".mk").waitFor();
	await newly(wide, ".mk-full");
	assert.deepEqual(await wide.locator(".mk-tabs button").allInnerTexts(), TABS.map((k) => k.en));
	assert.equal(await wide.locator(".my-tabs").isVisible(), true);
	for (const kind of [...TABS, ...WEAR]) {
		await kindTab(wide, kind.id);
		assert.deepEqual((await wide.locator(".mk-grid b").allInnerTexts()).map((x) => x.trim()), kind.items.map((i) => i[1]), kind.id);
		assert.ok(await fits(wide), kind.id);
	}
	await wide.waitForTimeout(300);
	await kindTab(wide, "hair");
	await wide.waitForTimeout(500);
	await shot(wide, "8-desktop");
	await wide.locator('.my-tabs [data-tab="season"]').click();
	await wide.locator('[data-pane="season"] > *').first().waitFor();
	assert.equal(await wide.locator(".mk").isVisible(), false);
	for (const [width, height] of [[320, 568], [768, 1024], [740, 360]]) {
		const p = await signedIn("m2@example.test", { viewport: { width, height } });
		await maker(p);
		for (const { id } of [...TABS, ...WEAR, { id: "number" }]) { await kindTab(p, id); assert.ok(await fits(p), `${width}: ${id}`); }
		await p.waitForTimeout(300);
		await shot(p, `9-${width}`);
		await p.context().close();
	}
	ok("desktop, English, small phone, tablet, a phone on its side");

	assert.deepEqual(errors, [], "no page error");
	assert.deepEqual(outside, [], "nothing sent outside this computer");
	ok("no page error, nothing sent outside this computer");
} finally {
	await browser?.close();
	dev.kill("SIGINT");
	await new Promise((r) => dev.once("exit", r));
	reset();
}
