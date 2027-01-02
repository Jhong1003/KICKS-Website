// Opens the site's main pages from dist/ in real Chrome and checks each one loads:
// HTTP 200, a title, a header and main content, and no script error. Run after `npm run build`:
//   node tests/pages-smoke.browser.mjs
// Needs playwright-core (or PLAYWRIGHT_MODULE pointing at a playwright index.mjs) and an
// installed Chrome. Nothing leaves 127.0.0.1: every other request is refused, and the
// /api/ calls a page makes (no Worker here) answer 404, which pages must cope with.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPlayersPath, mark } from "../functions/players.js";
import { DRAWINGS, KITS } from "../src/lib/character/outfit.js";
import { wornIn } from "../src/lib/character/team-kit.js";
import { teamMark } from "../src/lib/team-mark.js";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!fs.existsSync(path.join(root, "index.html"))) throw new Error("no dist/: run npm run build first");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".xml": "application/xml", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon", ".txt": "text/plain" };
/** Members' own characters, written into the player pages here as the Worker does it. */
let shown = {}, built = (html) => html; // built: a change to the page as it was built
let rest = null; // a promise: a player page is sent as far as its header, the rest once it is kept
const server = http.createServer((req, res) => {
	const { pathname } = new URL(req.url, "http://localhost");
	let file = path.join(root, decodeURIComponent(pathname));
	if (!file.startsWith(root)) return res.writeHead(403).end();
	if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
	if (!fs.existsSync(file)) {
		res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
		return res.end(fs.readFileSync(path.join(root, "404.html")));
	}
	res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
	if (!isPlayersPath(pathname)) return res.end(fs.readFileSync(file));
	const html = mark(built(fs.readFileSync(file, "utf8")), shown), cut = html.indexOf('<div class="pp-switch"');
	if (!rest || cut < 0) return res.end(html);
	res.write(html.slice(0, cut));
	rest.then(() => res.end(html.slice(cut)));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

/** The first built page under a folder (e.g. one player page), so the list follows the data. */
function firstUnder(dir, depth = 1) {
	const base = path.join(root, dir);
	const walk = (d, left) => {
		for (const name of fs.readdirSync(d).sort()) {
			const p = path.join(d, name);
			if (!fs.statSync(p).isDirectory()) continue;
			if (left === 1 && fs.existsSync(path.join(p, "index.html"))) return p;
			if (left > 1) { const hit = walk(p, left - 1); if (hit) return hit; }
		}
		return null;
	};
	const hit = walk(base, depth);
	assert.ok(hit, `no built page under ${dir}`);
	return `/${path.relative(root, hit).split(path.sep).join("/")}/`;
}
const league = JSON.parse(fs.readFileSync(new URL("../src/data/leagues.json", import.meta.url))).at(-1).id;
const PAGES = [
	"/", "/about/", "/league/", `/league/${league}/`, firstUnder(`league/${league}/team`), "/players/", firstUnder("players"),
	"/schedule/", "/hall-of-fame/", "/gallery/", firstUnder("gallery"), "/full-matches/", "/partners/", "/benefits/",
	"/join/", "/app/", "/privacy/", "/dream-team/", "/games/", "/7v7/", "/keeper/", "/freekick/", "/staff/", "/my/",
];

let browser;
const failures = [];
try {
	browser = await chromium.launch({ channel: "chrome", headless: true });
	await Promise.all([1280, 390].map(async (width) => {
		const context = await browser.newContext({ viewport: { width, height: 900 } });
		await context.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
		for (const p of PAGES) {
			const page = await context.newPage();
			const errors = [];
			page.on("pageerror", (e) => errors.push(`script error: ${e.message}`));
			page.on("console", (m) => {
				// Refused outside requests and the missing /api/ show up as failed loads; anything else is a real error.
				if (m.type() === "error" && !/Failed to load resource|net::ERR_FAILED/.test(m.text())) errors.push(`console: ${m.text()}`);
			});
			try {
				const res = await page.goto(origin + p, { waitUntil: "load" });
				if (res?.status() !== 200) errors.push(`HTTP ${res?.status()}`);
				await page.waitForTimeout(300); // scripts that run after load
				if (!(await page.title()).trim()) errors.push("no title");
				const main = ((await page.locator("main").first().innerText().catch(() => "")) ?? "").trim();
				if (main.length < 20) errors.push("main content empty");
				if ((await page.locator("header").count()) === 0) errors.push("no header");
			} catch (e) {
				errors.push(`did not load: ${e.message.split("\n")[0]}`);
			}
			if (errors.length) failures.push(`${p} @${width}px: ${errors.join(" | ")}`);
			else console.log(`ok - ${p} @${width}px`);
			await page.close();
		}
		await context.close();
	}));
	// The menu, in both languages: one row that fits from the narrowest desktop width on; on a small phone
	// it folds away, and opened every link can be reached.
	for (const locale of ["en-US", "ko-KR"]) {
		const context = await browser.newContext({ locale, viewport: { width: 861, height: 700 } });
		await context.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
		const page = await context.newPage();
		await page.goto(origin);
		for (const width of [861, 1000, 1280]) {
			await page.setViewportSize({ width, height: 700 });
			const links = await page.locator(".k-nav-list a").evaluateAll((all) => all.map((a) => a.getBoundingClientRect()).map((r) => [r.top, r.left, r.right]));
			assert.ok(new Set(links.map(([top]) => top)).size === 1 && links[0][1] >= 0 && links.at(-1)[2] <= width, `menu in one row at ${width}px, ${locale}`);
			assert.ok(links.every(([, left], i) => !i || left - links[i - 1][2] >= 16), `menu links apart at ${width}px, ${locale}`);
		}
		await page.setViewportSize({ width: 320, height: 568 });
		assert.equal(await page.locator(".k-nav").isVisible(), false);
		await page.locator(".k-menu-toggle").click();
		for (const link of await page.locator("#k-menu a").all()) {
			await link.scrollIntoViewIfNeeded();
			const box = await link.boundingBox();
			assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 568, `${await link.textContent()} in reach on a small phone, ${locale}`);
		}
		await context.close();
		console.log(`ok - menu at every width, ${locale}`);
	}
	// Without the Worker's answer (as for anyone My KICKS isn't open to): coming soon, and nothing of a member's screens.
	const soon = await browser.newPage({ locale: "ko-KR" });
	await soon.goto(`${origin}/my/`);
	await soon.getByRole("heading", { name: "현재 준비 중입니다" }).waitFor();
	assert.equal(await soon.locator("[data-state]:visible").count(), 1);
	await soon.close();
	console.log("ok - My KICKS says it is coming soon");
	// Members' own characters on the player list and the player's page: in their place from the first moment, with
	// nothing else shown before, and nothing moving when the drawing is there. Anyone without one is as built.
	{
		const look = { face: "05", skin: "5", hair: "wolf", dye: "brown", eye: "happy", brow: "arch", mouth: "open", glasses: "horn-1", socks: "navy", boots: "volt", ears: "gold", number: 10, band: false };
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
		let pictures = true; // false = they don't load, a promise = not before it
		const isPart = (url) => /\/_astro\/.*\.webp$/.test(url), asked = [];
		await context.route("**/*", async (route) => {
			const url = route.request().url();
			asked.push(url);
			if (isPart(url)) await pictures;
			return url.startsWith(origin) && (pictures || !isPart(url)) ? route.continue() : route.abort();
		});
		const view = await context.newPage(), errors = [];
		view.on("pageerror", (e) => errors.push(e.message));
		const open = async (at) => { await view.goto(origin + at, { waitUntil: "networkidle" }); await view.waitForTimeout(150); };
		/** Opens a page with its pictures held back; the returned function lets them go. */
		const held = async (at) => {
			let letGo; pictures = new Promise((r) => { letGo = r; });
			await view.goto(origin + at, { waitUntil: "domcontentloaded" }); // "load" waits for the pictures
			await view.evaluate(() => document.fonts.ready);
			await view.waitForTimeout(300);
			return () => { letGo(true); pictures = true; };
		};
		const card = (id) => view.locator(`[data-league-panel]:not([hidden]) .pl-card:has([data-character="${id}"])`), circle = (id) => card(id).locator("[data-character]");
		const head = view.locator(".pp-head"), slot = view.locator(".pp-slot:visible"), standIn = (within) => within.locator(".k-stand-in");
		/** One pixel of a canvas, by its place from 0 to 1. */
		const at = (canvas, x, y) => canvas.evaluate((c, [px, py]) => [...c.getContext("2d").getImageData(Math.round(c.width * px), Math.round(c.height * py), 1, 1).data], [x, y]);
		/** Where everything around the picture is. */
		const places = (within, ...parts) => within.evaluate((el, all) => all.map((q) => { const r = (q ? el.querySelector(q) : el)?.getBoundingClientRect(); return r && [r.x, r.y, r.width, r.height]; }), ["", ...parts]);
		await open("/players/");
		const ids = await view.locator("[data-league-panel]:not([hidden]) [data-character]").evaluateAll((all) => all.map((c) => c.dataset.character)), [mine, other] = ids;
		assert.equal(await view.locator("[data-league-panel]:not([hidden]) .k-stand-in:visible").count(), ids.length, "nobody has one: everyone as built");
		assert.equal(await view.locator("canvas").count(), 0);
		shown = { [mine]: look, "not-a-page": look };
		for (const width of [1280, 390]) {
			await view.setViewportSize({ width, height: 900 });
			const letGo = await held("/players/"), where = () => places(card(mine), ".pl-avatar", ".pl-name", ".pl-badges"), before = await where();
			assert.deepEqual([await standIn(circle(mine)).isVisible(), await circle(mine).locator("canvas").count(), await standIn(circle(other)).isVisible()], [false, 0, true], "its place is empty, not the initials");
			letGo();
			await circle(mine).locator("canvas").waitFor();
			assert.deepEqual(await where(), before, `nothing in the card moves at ${width}px`);
			assert.deepEqual([await view.locator("[data-character] canvas").count(), await standIn(circle(mine)).count(), await standIn(circle(other)).isVisible()], [1, 0, true], "that player's circle alone");
			const box = await circle(mine).locator("canvas").boundingBox(), around = await circle(mine).boundingBox();
			assert.deepEqual([box.width, box.height], [around.width, around.height]);
		}
		// In what their team in that league wears, from the page as built (src/data/team-kits.json).
		const kit = await circle(mine).getAttribute("data-kit"), wears = KITS[kit], cloth = [1, 3, 5].map((i) => parseInt((wears.vest ?? wears.cloth ?? wears.trim).slice(i, i + 2), 16));
		// How much of the circle is that colour, against the same character in another uniform. Only the collar's end is in it.
		const share = () => circle(mine).locator("canvas").evaluate((c, want) => {
			const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height); let n = 0;
			for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255 && want.every((v, j) => Math.abs(v - data[i + j]) < 24)) n++;
			return n / (c.width * c.height);
		}, cloth);
		const inTheirs = await share(), another = kit === "burgundy" ? "blue" : "burgundy";
		built = (html) => html.replaceAll(` data-kit="${kit}"`, ` data-kit="${another}"`);
		await open("/players/"); await circle(mine).locator("canvas").waitFor();
		const inAnother = await share();
		built = (html) => html;
		await open("/players/"); await circle(mine).locator("canvas").waitFor();
		assert.ok(inTheirs > 0.002 && inTheirs > 4 * inAnother, `their team's ${kit} shows in the circle: ${inTheirs}, in ${another} ${inAnother}`);
		const profiles = JSON.parse(fs.readFileSync(new URL("../src/data/player_profiles.json", import.meta.url))), kits = JSON.parse(fs.readFileSync(new URL("../src/data/team-kits.json", import.meta.url)));
		for (const el of await view.locator("[data-league-panel] [data-character]").evaluateAll((all) => all.map((c) => [c.closest("[data-league-panel]").dataset.leaguePanel, c.dataset.character, c.dataset.kit, c.dataset.vest ?? null]))) {
			const [league, id, ...has] = el, p = profiles.find((x) => x.id === id), { kit: want, vest } = wornIn(kits, league, p.leagues.find((x) => x.league === league).current_team_id, p.player_id);
			assert.deepEqual(has, [want, vest === null ? null : String(vest)], `${league} ${id}`);
		}
		// Everyone with one, on a phone: a team's whole row is drawn as it comes near, the cards to swipe to included; another league's once it is opened.
		shown = Object.fromEntries(ids.map((id, i) => [id, { ...look, number: i }]));
		await view.setViewportSize({ width: 390, height: 800 });
		await open("/players/");
		assert.equal(await view.locator("[data-character] .k-stand-in:visible").count(), 0, "no initials anywhere on the page, far down it neither");
		const rows = view.locator("[data-league-panel]:not([hidden]) .pl-team:not([hidden]) .pl-grid"), left = (row) => row.locator("[data-character]:not(:has(canvas))").count();
		for (const row of await rows.all()) {
			await row.scrollIntoViewIfNeeded();
			for (let i = 0; i < 100 && await left(row); i++) await view.waitForTimeout(50);
			assert.equal(await left(row), 0, "a team's whole row");
		}
		assert.equal(await view.locator("[data-league-panel][hidden] canvas").count(), 0, "not the leagues out of sight");
		// Their own page: the whole figure in place of the circle, on a computer and small phones.
		shown = { [mine]: look };
		const around = [".pp-slot", ".pp-name", ".pp-team", ".pp-wrapped"];
		for (const width of [1280, 390, 320]) {
			await view.setViewportSize({ width, height: 800 });
			const letGo = await held(`/players/${mine}/`), where = async () => [await places(head, ...around), await places(view.locator(".pp-switch"))], before = await where();
			assert.deepEqual([await standIn(slot).isVisible(), await head.locator("canvas").count()], [false, 0], "its place is empty, not the circle");
			letGo();
			const figure = slot.locator("canvas");
			await figure.waitFor();
			assert.deepEqual(await where(), before, `nothing moves at ${width}px`);
			const f = await figure.boundingBox(), [, place, name] = before[0];
			assert.ok(Math.abs(f.width / f.height - 647 / 1579) < 0.01 && f.height >= 200 && Math.abs(f.width - place[2]) < 0.1 && name[0] > f.x + f.width, `beside the name at ${width}px`);
			assert.ok(Math.abs(await figure.evaluate((c) => c.width / c.height) - 647 / 1579) < 0.005, "not stretched");
			assert.ok((await at(figure, 0.5, 0.5))[3] === 255 && (await at(figure, 0.02, 0.9))[3] === 0);
			assert.ok(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `fits at ${width}px`);
			// Pictures that don't load: the circle stands in, in the same place.
			pictures = false;
			await open(`/players/${mine}/`);
			assert.deepEqual([await standIn(slot).isVisible(), await head.locator("canvas").count(), await where()], [true, 0, before], `the circle stands in at ${width}px`);
			pictures = true;
		}
		// A vest's number is on the figure of someone whose last team wears one: another number, another picture.
		const last = (p) => wornIn(kits, p.leagues[0].league, p.leagues[0].current_team_id, p.player_id), vested = profiles.find((p) => p.leagues.length && last(p).vest !== null);
		if (vested) {
			const picture = async () => { await open(`/players/${vested.id}/`); await slot.locator("canvas").waitFor(); return slot.locator("canvas").evaluate((c) => c.toDataURL()); };
			shown = { [vested.id]: look };
			const as = await picture();
			assert.equal(await slot.getAttribute("data-vest"), String(last(vested).vest));
			built = (html) => html.replaceAll(/ data-vest="\d+"/g, ` data-vest="${last(vested).vest === 8 ? 1 : 8}"`);
			assert.notEqual(await picture(), as, "the vest's number is drawn");
			built = (html) => html; shown = { [mine]: look };
		}
		// Another league on a player's page: the header is that league's too, by its button and by the address alike.
		{
			// A team with a uniform goes by its uniform's colour.
			const leagues = JSON.parse(fs.readFileSync(new URL("../src/data/leagues.json", import.meta.url))).map((l) => ({ ...l, teams: l.teams.map((t) => ({ ...t, color: teamMark(kits.kits, l.id, t.team_id)?.color ?? t.color })) })), team = (s) => leagues.find((l) => l.id === s.league).teams.find((t) => t.team_id === s.current_team_id);
			const captains = JSON.parse(fs.readFileSync(new URL("../src/data/team-info.json", import.meta.url)));
			const different = (p) => new Set(p.leagues.map((s) => team(s)?.color)).size > 1, captain = (p) => p.leagues.map((s) => captains[s.league]?.[s.current_team_id]?.captain === p.name);
			const several = profiles.filter((p) => p.leagues.length > 1 && p.leagues.every(team) && different(p)), who = several.find((p) => new Set(captain(p)).size > 1) ?? several[0] ?? profiles.find((p) => p.leagues.length > 1 && p.leagues.every(team));
			assert.ok(who, "someone who played in more than one league");
			/** What the header shows, and what it should for one league (the newest one for the career). */
			const shows = () => view.evaluate(() => {
				const seen = (q) => [...document.querySelectorAll(q)].filter((el) => el.getClientRects().length), all = (q, f) => seen(q).map(f), probe = document.querySelector(".pp-head").appendChild(document.createElement("i"));
				const colour = (css) => { probe.style.background = css; return getComputedStyle(probe).backgroundColor; }, head = getComputedStyle(document.querySelector(".pp-head")).backgroundColor, circle = [...document.querySelectorAll(".pp-slot")].find((el) => getComputedStyle(el).display !== "none").querySelector(".k-stand-in"), avatar = circle && getComputedStyle(circle).backgroundColor; // none once the figure is drawn
				const colours = Object.fromEntries((window.teamColours ?? []).map((c) => [c, [colour(`color-mix(in srgb, ${c} 82%, #000)`), colour(c)]]));
				probe.remove();
				return {
					colour: Object.keys(colours).filter((c) => colours[c][0] === head && (!avatar || colours[c][1] === avatar)),
					team: all(".pp-team", (el) => [el.querySelector("a").getAttribute("href"), el.querySelector("a").innerText, Boolean(el.querySelector(".pp-c")), el.querySelector(".pp-team-league").innerText]),
					wears: [...document.querySelectorAll(".pp-slot")].filter((el) => getComputedStyle(el).display !== "none").map((el) => [el.dataset.kit, el.dataset.vest ?? null]),
					armband: [...document.querySelectorAll(".pp-slot")].filter((el) => getComputedStyle(el).display !== "none").map((el) => el.dataset.band !== "off"),
					wrapped: all(".pp-wrapped", (el) => el.getAttribute("href")),
					button: all("[data-league-button]", (el) => el).filter((el) => getComputedStyle(el).backgroundColor !== "rgb(255, 255, 255)" && getComputedStyle(el).color === "rgb(255, 255, 255)").map((el) => el.dataset.leagueButton),
					panel: all("[data-league-panel]", (el) => el.dataset.leaguePanel),
				};
			});
			const should = (p, id) => {
				const s = p.leagues.find((x) => x.league === id) ?? p.leagues[0], { kit, vest } = wornIn(kits, s.league, s.current_team_id, p.player_id), [season, n] = s.league.split("-L"), to = `/wrapped/${s.league}/${p.id}/`;
				return { colour: [team(s).color], team: [[`/league/${s.league}/team/${s.current_team_id}/`, `${team(s).name} ›`, captains[s.league]?.[s.current_team_id]?.captain === p.name, `${season} League ${n}`]],
					wears: [[kit, vest === null ? null : String(vest)]], armband: [captains[s.league]?.[s.current_team_id]?.captain === p.name], wrapped: fs.existsSync(path.join(root, to, "index.html")) ? [to] : [], button: [id], panel: [id] };
			};
			await view.addInitScript((c) => { window.teamColours = c; }, [...new Set(leagues.flatMap((l) => l.teams.map((t) => t.color)))]);
			const isScript = (url) => /\/_astro\/.*\.js$/.test(url.pathname);
			for (const has of [true, false]) {
				shown = has ? { [who.id]: look } : {};
				const ids = [...who.leagues.map((s) => s.league), "career"], at = `/players/${who.id}/`;
				await view.setViewportSize({ width: 390, height: 800 });
				await open(at);
				assert.deepEqual(await shows(), should(who, ids[0]), "opens on the newest league");
				const drawings = {};
				for (const id of [...ids.slice(1), ids[0]]) {
					await view.locator(`[data-league-button="${id}"]`).click();
					assert.deepEqual(await shows(), should(who, id), `${id} by its button`);
					assert.deepEqual([await view.locator("[data-league-button][aria-pressed=true]").evaluateAll((all) => all.map((b) => b.dataset.leagueButton)), new URL(view.url()).searchParams.get("league")], [[id], id]);
					if (has) drawings[id] = await slot.locator("canvas").evaluate((c) => c.toDataURL()); // there already
					else assert.equal(await standIn(slot).isVisible(), true, "the circle, in that league's colour");
				}
				if (has) {
					assert.equal(drawings.career, drawings[ids[0]]);
					for (const [i, a] of ids.slice(0, -1).entries()) for (const b of ids.slice(i + 1, -1)) if (String(should(who, a).wears) !== String(should(who, b).wears)) assert.notEqual(drawings[a], drawings[b], `${a} and ${b}: not in the same clothes`);
				}
				// By its address: right before any of the page's scripts has run, so nothing of another league is seen first.
				await context.route(isScript, (route) => route.abort());
				for (const id of ids) {
					await view.goto(`${origin}${at}?league=${id}`, { waitUntil: "networkidle" });
					assert.deepEqual(await shows(), should(who, id), `${id} by its address`);
				}
				// And with the header alone sent so far: already that league's, the place for the figure empty.
				for (const id of ids) {
					let letGo; rest = new Promise((r) => { letGo = r; });
					await view.goto(`${origin}${at}?league=${id}`, { waitUntil: "commit" });
					await view.locator(".pp-team:visible").waitFor();
					assert.deepEqual([await shows(), await standIn(slot).isVisible()], [{ ...should(who, id), button: [], panel: [] }, !has], `${id}: the header by itself`);
					letGo(); rest = null;
					await view.waitForLoadState("networkidle");
					assert.deepEqual([await shows(), await view.locator("[data-league-button][aria-pressed=true]").evaluateAll((all) => all.map((b) => b.dataset.leagueButton))], [should(who, id), [id]], "the same with the rest, the button too");
				}
				await context.unroute(isScript);
				// One league's figure that can't be drawn: its circle alone stands in, the other league's figure is there.
				if (has) {
					built = (html) => ids.slice(0, -1).reduce((all, id, i) => all.replace(new RegExp(`(data-in="${id}[^"]*" data-kit=")[^"]+`), i ? "$1vest-red" : "$1white"), html);
					const isUniform = /\/_astro\/uniform\.[^/]*\.webp$/;
					await context.route(isUniform, (route) => route.abort());
					await view.goto(origin + at, { waitUntil: "networkidle" });
					await view.locator(".pp-slot.is-failed").waitFor();
					assert.deepEqual([await standIn(slot).isVisible(), await slot.locator("canvas").count()], [true, 0], "the circle stands in for it");
					await view.locator(`[data-league-button="${ids[1]}"]`).click();
					await slot.locator("canvas").waitFor();
					assert.equal(await view.locator(".pp-slot.is-failed").count(), 1, "only there");
					await context.unroute(isUniform); built = (html) => html;
				}
				await open(`${at}?league=${ids[1]}`);
				assert.deepEqual([await shows(), await view.locator("[data-league-button][aria-pressed=true]").getAttribute("data-league-button")], [should(who, ids[1]), ids[1]]);
				if (has) await slot.locator("canvas").waitFor();
				await open(`${at}?league=nothing`);
				assert.deepEqual(await shows(), should(who, ids[0]), "a league they weren't in: the newest");
			}
			// An armband saved is drawn only in the leagues they were a captain in, on a hand-drawn original too.
			const drawing = { drawing: DRAWINGS[0], socks: "navy", boots: "volt", ears: "gold", number: 10, band: false }, ids = [...who.leagues.map((s) => s.league), "career"], figures = {};
			for (const [kind, character] of Object.entries({ parts: look, drawing })) for (const band of [false, true]) {
				shown = { [who.id]: { ...character, band } };
				if (!band) built = (html) => html.replaceAll(' data-band="off"', ""); // to compare with: none saved, and nothing said about it
				await open(`/players/${who.id}/`);
				built = (html) => html;
				for (const id of ids) {
					await view.locator(`[data-league-button="${id}"]`).click();
					await slot.locator("canvas").waitFor();
					const figure = await slot.locator("canvas").evaluate((c) => c.toDataURL());
					if (band) assert.equal(figure !== figures[kind + id], should(who, id).armband[0], `${kind}, ${id}: the armband`);
					else figures[kind + id] = figure;
				}
			}
			shown = { [mine]: look };
		}
		pictures = false;
		await open("/players/");
		assert.deepEqual([await standIn(circle(mine)).isVisible(), await view.locator("canvas").count()], [true, 0], "the initials stand in");
		// Pictures that never come, or a page whose scripts don't run: the same after a while, by the stylesheet alone.
		for (const [at, within] of [["/players/", circle(mine)], [`/players/${mine}/`, slot]]) {
			const letGo = await held(at);
			assert.deepEqual(await standIn(within).evaluate((el) => {
				const [wait] = el.getAnimations(), now = () => getComputedStyle(el).visibility, seen = [wait.effect.getTiming().delay, now()];
				wait.currentTime = 9_900; seen.push(now()); wait.currentTime = 10_100; seen.push(now());
				return seen;
			}), [10_000, "hidden", "hidden", "visible"]);
			letGo();
			await within.locator("canvas").waitFor();
		}
		// Someone without one: the circle, the name beside it, as before there were any.
		await open(`/players/${other}/`);
		assert.deepEqual([await standIn(slot).isVisible(), await head.locator("canvas").count()], [true, 0]);
		// The older drawing in player-photos.json is for link previews: no page shows or loads it.
		const photos = JSON.parse(fs.readFileSync(new URL("../src/data/player-photos.json", import.meta.url)));
		for (const [id, { preview }] of Object.entries(photos).filter(([, p]) => p.preview)) {
			for (shown of [{}, { [id]: look }]) for (const at of ["/players/", `/players/${id}/`]) {
				await open(at);
				assert.doesNotMatch(await view.locator("main").innerHTML(), new RegExp(preview.replaceAll(".", "\\.")), at);
			}
		}
		assert.deepEqual(asked.filter((url) => /\/players\/[^/]+\.\w+$/.test(new URL(url).pathname) && Object.values(photos).some((p) => p.preview && url.endsWith(p.preview))), []);
		// The Hall of Fame: a champions' captain on the bench with the cup, the winners with their trophies, faces in the
		// champions' circles; for anyone without a character the cup, the trophy and the initials.
		{
			await view.setViewportSize({ width: 1280, height: 900 });
			const holds = view.locator(".hof-champ-top, .has-trophy"), figures = view.locator(".hof-fig canvas"), faces = view.locator(".hof-avatar canvas");
			/** Down the page and back, so everything has come near, until all of it is there. */
			const all = async () => {
				for (let y = 0; y < 4000; y += 500) { await view.evaluate((to) => new Promise((r) => { scrollTo(0, to); requestAnimationFrame(() => requestAnimationFrame(r)); }), y); }
				await view.evaluate(() => scrollTo(0, 0));
				await view.waitForFunction(() => [...document.querySelectorAll(".hof [data-look]")].every((el) => el.querySelector("canvas, .is-failed") || el.matches(".is-failed")));
			};
			/** Where every card, circle and place is; and words under a figure, or anything out of its card or off the page. */
			const spots = () => view.evaluate(() => [...document.querySelectorAll(".hof article, .hof-champ-top, .hof-aw-name, .hof-aw-value, .hof-aw-row, .hof-avatar, [data-look] .hof-fig, .hof-fig[data-look]")].map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y + scrollY, r.width, r.height].map(Math.round).join(" "); }));
			const wrong = () => view.evaluate(() => {
				const box = (el) => el.getBoundingClientRect(), hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1, bad = document.documentElement.scrollWidth > innerWidth ? ["wider than the page"] : [];
				for (const card of document.querySelectorAll(".hof-champ-top, .hof-aw-card, .hof-aw-row")) {
					const drawn = [...card.querySelectorAll("canvas, svg")].map(box).filter((r) => r.width), words = document.createTreeWalker(card, NodeFilter.SHOW_TEXT), c = box(card);
					for (const r of drawn) if (r.left < c.left || r.right > c.right || r.top < c.top || r.bottom > c.bottom + 1) bad.push("out of its card");
					drawn.forEach((r, i) => drawn.slice(i + 1).forEach((q) => { if (hit(r, q)) bad.push("one over another"); }));
					while (words.nextNode()) {
						if (!words.currentNode.data.trim()) continue;
						const range = document.createRange(); range.selectNodeContents(words.currentNode);
						for (const w of range.getClientRects()) { if (drawn.some((r) => hit(r, w))) bad.push(`over "${words.currentNode.data.trim()}"`); if (w.width && w.right > c.right) bad.push(`cut: "${words.currentNode.data.trim()}"`); }
					}
				}
				return bad;
			});
			shown = {};
			await open("/hall-of-fame/");
			const places = await view.locator(".hof [data-character]").evaluateAll((els) => els.map((el) => ({ id: el.dataset.character, circle: el.matches(".hof-avatar") }))), everyone = Object.fromEntries(places.map(({ id }, i) => [id, { ...look, number: i }]));
			assert.ok(places.some((p) => p.circle) && places.some((p) => !p.circle), "places for figures and faces");
			assert.deepEqual([await view.locator(".hof .k-stand-in:visible").count(), await view.locator(".hof canvas").count()], [await view.locator(".hof .k-stand-in").count(), 0], "nobody has one: as built");
			// Whoever stands or sits there wears what their team in that league did; the armband is the captain's.
			for (const [leagueId, id, ...has] of await view.locator(".hof-roster [data-character], .hof-champ-top[data-character] .hof-fig[data-pose=bench], .has-trophy .hof-fig").evaluateAll((els) => els.map((el) => [el.dataset.scope ?? new URL((el.closest(".hof-champ") ?? el).querySelector(".hof-champ-link").href).pathname.split("/")[2], el.closest("[data-character]")?.dataset.character, el.dataset.kit, el.dataset.vest ?? null, el.dataset.band !== "off"]))) {
				const p = profiles.find((x) => x.id === id), captains = JSON.parse(fs.readFileSync(new URL("../src/data/team-info.json", import.meta.url)));
				if (!p) continue;
				const teamId = p.leagues.find((x) => x.league === leagueId).current_team_id, { kit: want, vest } = wornIn(kits, leagueId, teamId, p.player_id);
				assert.deepEqual(has, [want, vest === null ? null : String(vest), captains[leagueId]?.[teamId]?.captain === p.name], `${leagueId} ${id}`);
			}
			// Someone's awards are held in another way each time.
			const held3 = await view.locator(".hof-fig[data-award]").evaluateAll((els) => els.map((el) => [el.closest("[data-character]")?.dataset.character, el.dataset.pose])), count = {};
			for (const [id, pose] of held3) if (id) { count[id] = (count[id] ?? -1) + 1; assert.equal(pose, ["both", "thumb", "two"][count[id] % 3], id); }
			// The same page with an award shared by two: both with their trophies in one row, or one trophy for both.
			const two = (html) => {
				const from = html.indexOf('<article class="hof-aw-card k-card has-trophy" data-character="'), to = html.indexOf("</article>", from), card = html.slice(from, to), id = /data-character="([^"]+)"/.exec(card)[1], another = Object.keys(everyone).find((x) => x !== id);
				const fig = card.slice(card.indexOf('<span class="hof-fig"'), card.indexOf("</svg>") + "</svg></span>".length), one = (who) => fig.replace('class="hof-fig"', `class="hof-fig" data-character="${who}"`);
				return html.slice(0, from) + card.replace(/ data-character="[^"]+"/, "").replace("has-trophy", "has-trophy is-shared").replace(fig, one(id) + one(another)) + html.slice(to);
			};
			const some = places.find((p) => !p.circle).id;
			for (const [name, who, as] of [["everyone", everyone, (html) => html], ["one of them", { [some]: look }, (html) => html], ["nobody", {}, (html) => html], ["an award for two", everyone, two], ["an award for two, one with a character", { [some]: look }, two], ["an award for two without", {}, two]]) {
				shown = who; built = as;
				for (const width of who === everyone ? [1280, 1000, 390, 320] : [1280, 390]) {
					await view.setViewportSize({ width, height: 900 });
					const letGo = await held("/hall-of-fame/"), before = await spots(), marked = await view.locator(".hof [data-look]").count();
					assert.deepEqual([await view.locator(".hof [data-look] .k-stand-in:visible, .hof canvas").count(), marked > 0], [0, name !== "nobody" && name !== "an award for two without"], `${name} at ${width}px: their places are empty first`);
					letGo();
					await all();
					assert.deepEqual([await figures.count() + await faces.count(), await view.locator(".hof .is-failed").count()], [marked, 0], `${name} at ${width}px: everyone who has one`);
					assert.deepEqual(await spots(), before, `${name} at ${width}px: nothing moves`);
					assert.deepEqual(await wrong(), [], `${name} at ${width}px`);
					assert.equal(await holds.evaluateAll((els) => els.filter((el) => ![...el.querySelectorAll("canvas, svg")].some((x) => x.getBoundingClientRect().width)).length), 0, `${name} at ${width}px: something in every card`);
				}
			}
			assert.equal(await view.locator(".is-shared svg.trophy:visible").count(), 1, "one trophy for both");
			built = (html) => html;
			// Pictures that don't load: the cup and the trophies in the same places. In a page without scripts too, after a while.
			for (const width of [1280, 390]) {
				await view.setViewportSize({ width, height: 900 });
				shown = everyone;
				const letGo = await held("/hall-of-fame/"), before = await spots();
				assert.deepEqual(await view.locator(".hof [data-look] .hof-fig .k-stand-in").first().evaluate((el) => { const [wait] = el.getAnimations(); return wait.effect.getTiming().delay; }), 10_000);
				letGo();
				pictures = false;
				await view.goto(`${origin}/hall-of-fame/`, { waitUntil: "networkidle" });
				await all();
				assert.deepEqual([await figures.count(), await view.locator(".hof .k-stand-in:visible").count()], [0, await view.locator(".hof .k-stand-in").count()], `at ${width}px`);
				assert.deepEqual([await spots(), await wrong()], [before, []], `stand-ins in place at ${width}px`);
				pictures = true;
			}
			// One picture that never comes holds up its own figure alone.
			{
				const slow = /\/_astro\/pose-bench-cup\.[^/]*\.webp$/, still = [];
				await context.route(slow, (route) => { still.push(route); });
				const [captain] = await view.locator(".hof-champ-top[data-character]:has([data-pose=bench])").evaluateAll((els) => els.map((el) => el.dataset.character));
				await view.goto(`${origin}/hall-of-fame/`, { waitUntil: "domcontentloaded" });
				for (let y = 0; y < 4000; y += 500) { await view.evaluate((to) => new Promise((r) => { scrollTo(0, to); requestAnimationFrame(() => requestAnimationFrame(r)); }), y); }
				await view.waitForFunction(() => [...document.querySelectorAll(".hof [data-look]")].every((el) => el.querySelector("canvas") || el.querySelector("[data-pose=bench]")));
				assert.ok(captain && still.length === 1 && await view.locator("[data-pose=bench] canvas").count() === 0, "all but the bench");
				await context.unroute(slow);
				await Promise.all(still.map((route) => route.continue()));
				await view.waitForFunction(() => document.querySelectorAll("[data-pose=bench] canvas").length); // and there once it comes
			}
			// Every figure is another picture where the pose, the trophy or the clothes are; none is empty or stretched.
			await view.setViewportSize({ width: 1280, height: 900 });
			shown = Object.fromEntries(Object.keys(everyone).map((id) => [id, look]));
			await open("/hall-of-fame/"); await all();
			const drawn = await figures.evaluateAll((els) => els.map((c) => { const slot = c.parentElement, r = c.getBoundingClientRect(), { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height); let ink = 0; for (let i = 3; i < data.length; i += 4) if (data[i] > 128) ink++; return { as: JSON.stringify({ ...slot.dataset }), url: c.toDataURL(), ink: ink / (c.width * c.height), stretch: r.width / r.height / (c.width / c.height), size: r.height }; }));
			assert.ok(drawn.length);
			for (const f of drawn) assert.ok(f.ink > 0.3 && Math.abs(f.stretch - 1) < 0.02 && f.size > 120, `${f.as} ${f.ink} ${f.stretch} ${f.size}`);
			assert.equal(new Set(drawn.map((f) => f.url)).size, new Set(drawn.map((f) => f.as)).size);
			// A hand-drawn original too, in its own mouth on the bench.
			shown = Object.fromEntries(Object.keys(everyone).map((id) => [id, { drawing: DRAWINGS[0], socks: "navy", boots: "volt", ears: "gold", number: 10, band: true }]));
			await open("/hall-of-fame/"); await all();
			assert.deepEqual([await figures.count(), await view.locator(".hof .is-failed").count()], [drawn.length, 0]);
		}
		assert.deepEqual(errors, []);
		shown = {};
		await context.close();
		console.log("ok - members' own characters on the player list, the player's page and in the Hall of Fame");
	}
	{
		// The schedule shows a time only where the entry says so.
		const schedule = JSON.parse(fs.readFileSync("src/data/schedule.json", "utf8")).filter((e) => e.date);
		const perks = JSON.parse(fs.readFileSync("src/data/perks.json", "utf8")).filter((p) => p.active);
		const on = async (path, date) => {
			const view = await browser.newPage({ viewport: { width: 375, height: 800 }, locale: "ko-KR", timezoneId: "America/Chicago" });
			await view.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
			if (date) await view.clock.setFixedTime(new Date(`${date}T18:00:00Z`));
			await view.goto(origin + path, { waitUntil: "load" });
			return view;
		};
		const list = await on("/schedule/");
		for (const e of schedule.filter((x) => x.time_ko)) {
			const row = await list.locator(`[data-row-date="${e.date}"]`).first().evaluate((r) => [...r.querySelectorAll("[data-lang=ko], .sch-row-place")].map((n) => n.textContent).join("|"));
			assert.equal(row.includes(e.time_ko), e.show_time === true, `${e.date}: ${row}`);
		}
		await list.close();
		// The partner page's discount line goes by itself after the last day.
		const last = perks.map((p) => p.valid_until).filter(Boolean).sort().at(-1);
		if (last && perks.every((p) => p.valid_until && p.next_season)) {
			const text = async (date) => { const view = await on("/partners/", date); const t = await view.locator("[data-partner-line]").innerText(); await view.close(); return t; };
			assert.match(await text(last), /할인을 받을 수 있습니다/);
			assert.equal(await text(new Date(Date.parse(last) + 86_400_000).toISOString().slice(0, 10)), `${perks[0].next_season} 혜택 준비 중`);
		}
		console.log("ok - times on the schedule, and the partner page's line after the last day");
	}
	// A missing page gets the site's own 404 page.
	const page = await browser.newPage();
	const res = await page.goto(`${origin}/no-such-page/`);
	assert.equal(res.status(), 404);
	assert.ok((await page.title()).trim(), "404 page has a title");
	console.log("ok - missing page shows the 404 page");
} finally {
	await browser?.close();
	server.close();
}
if (failures.length) {
	console.error(`${failures.length} page(s) failed:\n${failures.join("\n")}`);
	process.exit(1);
}
console.log(`${PAGES.length * 2 + 6} checks passed`);
