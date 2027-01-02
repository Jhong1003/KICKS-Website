// The league pages in real Chrome, for /league/ and every league in leagues.json: tabs, links,
// back/forward, week links, title chances, phone widths and the page without JavaScript.
// Run after `npm run build`:
//   node tests/league-ui.browser.mjs
// Needs playwright-core (or PLAYWRIGHT_MODULE pointing at a playwright index.mjs) and an
// installed Chrome. Nothing leaves 127.0.0.1.
//
// No league, week, team or number is written here: what a page must show is worked out from
// src/data, so the checks hold before a league's first match, in the middle and after its end.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { teamMark } from "../src/lib/team-mark.js";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!fs.existsSync(path.join(root, "index.html"))) throw new Error("no dist/: run npm run build first");
const data = (name) => JSON.parse(fs.readFileSync(new URL(`../src/data/${name}.json`, import.meta.url), "utf8"));
const leagues = data("leagues"), allMatches = data("matches"), table = data("league_table"), leaderboard = data("player_leaderboard"), profiles = data("player_profiles");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = http.createServer((req, res) => {
	let file = path.join(root, decodeURIComponent(new URL(req.url, "http://localhost").pathname));
	if (!file.startsWith(root)) return res.writeHead(403).end();
	if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
	if (!fs.existsSync(file)) return res.writeHead(404).end();
	res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
	res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const { kits } = data("team-kits");
const TABS = ["overview", "table", "results", "player-stats", "forecasts"];

/** What a league's page must show, from the data. */
function expected(league) {
	const matches = allMatches.filter((m) => m.league === league.id);
	const done = matches.filter((m) => m.status === "completed");
	const rows = table.filter((r) => r.league === league.id);
	const teamName = (id) => league.teams.find((t) => t.team_id === id).name;
	const weeks = [...new Set(matches.map((m) => m.week))].sort((a, b) => b - a);
	return {
		matches, done, rows, weeks,
		finished: done.length > 0 && matches.every((m) => m.status !== "scheduled"),
		// Standings order, teams without a row after them.
		teamIds: [...new Set([...rows.map((r) => r.team_id), ...league.teams.map((t) => t.team_id)])],
		tableTeams: (rows.length ? rows.map((r) => r.team_id) : league.teams.map((t) => t.team_id)).map(teamName),
		marks: (rows.length ? rows : league.teams).map((t) => teamMark(kits, league.id, t.team_id)?.line ?? "square"),
		defaultWeek: weeks.find((w) => done.some((m) => m.week === w)) ?? weeks[0],
		players: leaderboard.filter((r) => r.league === league.id),
	};
}

async function checkLeague(context, league, base) {
	const want = expected(league);
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));
	const at = (rest) => origin + base + rest;
	const tab = (id) => page.locator(`[data-league-tab="${id}"]`);
	/** Exactly one panel shows, and its tab is the selected one. */
	const shows = async (id, why) => {
		const panels = await page.locator("[data-league-panel]").evaluateAll((els) => els.filter((e) => e.getClientRects().length).map((e) => e.id));
		assert.deepEqual(panels, [id], `${why}: panel`);
		assert.deepEqual(await page.locator('[data-league-tab][aria-selected="true"]').evaluateAll((els) => els.map((e) => e.dataset.leagueTab)), [id], `${why}: tab`);
	};
	/** A fresh load: going only to another #hash would keep the page. */
	const open = async (rest) => { await page.goto("about:blank"); await page.goto(at(rest)); };

	await open("");
	assert.deepEqual(await page.locator("[data-league-tab]").evaluateAll((els) => els.map((e) => e.dataset.leagueTab)), TABS);
	await shows("overview", "no hash");
	const ids = await page.locator("main [id]").evaluateAll((els) => els.map((e) => e.id));
	assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], "every id once: links and tabs go by it");
	assert.deepEqual(await page.locator(".lg-mini-team").allInnerTexts(), want.tableTeams, "overview: standings order");
	// Before each name: the team's small uniform, or a square for a team without one.
	const marks = (rows) => page.locator(rows).evaluateAll((all) => all.map((row) => row.querySelector(".k-team-shirt path")?.getAttribute("stroke") ?? (row.querySelector(".k-team-dot") && "square")));
	assert.deepEqual(await marks(".lg-mini-table li"), want.marks, "overview: uniforms");
	assert.equal(await page.locator(".lg-champ").count() > 0, want.finished, "a champion card only in a finished league");

	// ---- Tabs, history, keyboard ----
	for (const id of TABS.slice(1)) {
		await tab(id).click();
		await shows(id, `click ${id}`);
		assert.ok(page.url().endsWith(`#${id}`), `${id} in the address`);
	}
	await page.goBack();
	await shows(TABS.at(-2), "back");
	await page.goForward();
	await shows(TABS.at(-1), "forward");
	await tab(TABS.at(-1)).focus();
	for (const [key, id] of [["ArrowRight", TABS[0]], ["ArrowLeft", TABS.at(-1)], ["Home", TABS[0]], ["End", TABS.at(-1)]]) {
		await page.keyboard.press(key);
		await shows(id, key);
	}

	// ---- Direct links, old ones included, and a reload ----
	for (const [hash, id] of [...TABS.map((t) => [t, t]), ["player-stats-title", "player-stats"], ["standings", "table"], ["title-race", "forecasts"]]) {
		await open(`#${hash}`);
		await shows(id, `#${hash}`);
	}
	await page.reload();
	await shows("forecasts", "reload");

	// ---- Table ----
	await open("#table");
	const tableRows = page.locator("#table .k-standings tbody tr");
	assert.equal(await tableRows.count(), want.tableTeams.length);
	assert.deepEqual(await page.locator("#table .k-standings .k-team-link").allInnerTexts(), want.tableTeams, "table order");
	assert.deepEqual(await marks("#table .k-standings tbody tr"), want.marks, "table: uniforms");
	const ranks = (await page.locator("#table .k-standings-rank").allInnerTexts()).map((t) => t.trim());
	assert.deepEqual(ranks, want.rows.length
		? want.rows.map((r) => (want.rows.filter((o) => o.rank === r.rank).length > 1 ? `T${r.rank}` : String(r.rank)))
		: want.tableTeams.map(() => "–"), "official ranks, none before the first result");

	// ---- Results: one tab per week, the latest played week first, week links ----
	await open("#results");
	const selectedWeek = () => page.locator('.week-tab[aria-selected="true"]').evaluateAll((els) => els.map((e) => Number(e.dataset.week)));
	assert.deepEqual(await page.locator(".week-tab").evaluateAll((els) => els.map((e) => Number(e.dataset.week))), want.weeks, "week tabs");
	if (want.weeks.length) assert.deepEqual(await selectedWeek(), [want.defaultWeek], "opens on the latest played week");
	for (const week of want.weeks) {
		const ofWeek = want.matches.filter((m) => m.week === week);
		for (const rest of [`?week=${week}`, `?week=${week}#results`]) {
			await open(rest);
			await shows("results", rest);
			assert.deepEqual(await selectedWeek(), [week], rest);
		}
		const panel = page.locator(`[data-week-panel="${week}"]`);
		assert.equal(await panel.isVisible(), true);
		assert.equal(await panel.locator(".match-card").count(), ofWeek.length, `week ${week}: every match`);
		assert.deepEqual((await panel.locator(".match-score").allTextContents()).map((t) => t.trim()).sort(),
			ofWeek.map((m) => (m.status === "completed" ? `${m.home_score} – ${m.away_score}` : m.status === "cancelled" ? "Cancelled취소" : "vs")).sort(), `week ${week}: scores`);
	}
	if (want.weeks.length > 1) { // the week stays in the address while tabs change
		const week = want.weeks.at(-1);
		await open(`?week=${week}#results`);
		await tab("player-stats").click();
		assert.ok(page.url().endsWith(`?week=${week}#player-stats`));
		await page.goBack();
		await shows("results", "back to the week");
		assert.deepEqual(await selectedWeek(), [week]);
	}

	// ---- Player stats: visible ranks 1, 2, 3 …; only inactive players may be left out ----
	await open("#player-stats");
	const shown = await page.locator(".player-stats-table tbody tr").evaluateAll((els) => els.map((tr) => [Number(tr.cells[0].textContent), tr.querySelector("a").getAttribute("href").split("/")[2]]));
	assert.deepEqual(shown.map(([rank]) => rank), shown.map((_, i) => i + 1), "player ranks");
	const shownIds = new Set(shown.map(([, id]) => id));
	assert.deepEqual(shown.map(([, id]) => id), want.players.filter((p) => shownIds.has(p.id)).map((p) => p.id), "the data's order");
	for (const p of want.players) if (!shownIds.has(p.id)) assert.equal(profiles.find((x) => x.id === p.id)?.status, "inactive", `${p.id} is missing from the player stats`);

	// ---- Title chances: worked out once, in the standings order, read-only ----
	await open("#forecasts");
	const sim = page.locator(".championship-simulator");
	assert.equal(await sim.locator("[role=alert]").count(), 0, "the title chances can be worked out");
	const model = JSON.parse(await sim.getAttribute("data-model"));
	const rules = league.rules;
	assert.equal(model.remaining.length, rules.weeks * rules.matches_per_week - want.matches.filter((m) => m.status !== "scheduled").length, "matches remaining");
	assert.deepEqual(await sim.locator("[data-team-id]").evaluateAll((els) => els.map((e) => e.dataset.teamId)), want.teamIds, "standings order, never by chance");
	assert.equal(await sim.locator("form, input").count(), 0);
	const credits = async () => (await sim.locator("[data-credit]").allInnerTexts()).map((t) => t.trim());
	const meta = () => sim.locator("[data-simulator-meta]").innerText();
	if (want.done.length === 0 && model.remaining.length > 0) {
		assert.match(await sim.locator("[data-simulator-status]").innerText(), /No completed matches yet/);
		assert.ok((await credits()).every((c) => c === "—"), "no number before the first result");
	} else {
		await page.waitForFunction(() => {
			const el = document.querySelector(".championship-simulator");
			return !el.hasAttribute("aria-busy") && el.querySelector("[data-simulator-status]").textContent === "";
		});
		const exact = model.remaining.length === 0 || model.lambda === 0;
		assert.equal((await meta()).trim(), `${exact ? "Exact result" : "10,000 simulations"} · ${model.remaining.length} matches remaining`);
		const first = await credits();
		const share = (c) => (c === "Clinched" || c === ">99.9%" ? 100 : c === "Eliminated" || c === "<0.1%" ? 0 : /^\d+\.\d%$/.test(c) ? parseFloat(c) : NaN);
		const total = first.reduce((sum, c) => sum + share(c), 0);
		assert.ok(Math.abs(total - 100) <= 0.1 * first.length, `the chances add up to 100%: ${first.join(", ")}`);
		if (want.finished) {
			const champions = want.rows.filter((r) => r.rank === 1).length;
			want.rows.forEach((r, i) => assert.ok(Math.abs(share(first[i]) - (r.rank === 1 ? 100 / champions : 0)) <= 0.1, `${r.team_id}: ${first[i]}`));
		}
		const calls = await page.evaluate(() => window.randomCalls);
		await tab("overview").click();
		await tab("forecasts").click();
		assert.deepEqual(await credits(), first, "the same numbers after changing tabs");
		assert.equal(await page.evaluate(() => window.randomCalls), calls, "not worked out again");
	}

	// ---- No sideways scrolling, on phones or a tablet ----
	for (const width of [320, 375, 768]) {
		await page.setViewportSize({ width, height: 900 });
		for (const id of TABS) {
			await tab(id).click();
			assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${id} at ${width}px scrolls sideways`);
		}
	}
	assert.deepEqual(errors, [], "script errors");
	await page.close();
}

let browser;
const failures = [];
try {
	browser = await chromium.launch({ channel: "chrome", headless: true });
	const local = (context) => context.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
	// /league/ opens on one of the leagues; which one is read from the page itself.
	const landing = await (await fetch(`${origin}/league/`)).text();
	const landingId = /href="\/league\/([^/"]+)\/team\//.exec(landing.slice(landing.indexOf("data-league-view")))?.[1];
	const landingLeague = leagues.find((l) => l.id === landingId);
	assert.ok(landingLeague, `/league/ shows no known league (${landingId})`);
	await Promise.all([["/league/", landingLeague], ...leagues.map((l) => [`/league/${l.id}/`, l])].map(async ([base, league]) => {
		const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
		await local(context);
		await context.addInitScript(() => {
			const original = Math.random;
			window.randomCalls = 0;
			Math.random = () => { window.randomCalls++; return original(); };
		});
		try {
			await checkLeague(context, league, base);
			console.log(`ok - ${base} (${league.id})`);
		} catch (e) {
			failures.push(`${base} (${league.id}): ${e.stack}`);
		}
		await context.close();
	}));
	// Without JavaScript every section stays on the page.
	const nojs = await browser.newContext({ javaScriptEnabled: false });
	await local(nojs);
	const page = await nojs.newPage();
	try {
		await page.goto(`${origin}/league/`);
		for (const id of TABS) assert.equal(await page.locator(`#${id}`).isVisible(), true, `${id} without JavaScript`);
		assert.match(await page.locator(".championship-simulator noscript").innerText(), /JavaScript/);
		console.log("ok - without JavaScript");
	} catch (e) {
		failures.push(`without JavaScript: ${e.stack}`);
	}
} finally {
	await browser?.close();
	server.close();
}
if (failures.length) {
	console.error(`${failures.length} page(s) failed:\n${failures.join("\n")}`);
	process.exit(1);
}
console.log(`${leagues.length + 2} checks passed`);
