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

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!fs.existsSync(path.join(root, "index.html"))) throw new Error("no dist/: run npm run build first");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".xml": "application/xml", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon", ".txt": "text/plain" };
const server = http.createServer((req, res) => {
	let file = path.join(root, decodeURIComponent(new URL(req.url, "http://localhost").pathname));
	if (!file.startsWith(root)) return res.writeHead(403).end();
	if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
	if (!fs.existsSync(file)) {
		res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
		return res.end(fs.readFileSync(path.join(root, "404.html")));
	}
	res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
	res.end(fs.readFileSync(file));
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
	for (const width of [1280, 390]) {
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
	}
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
	// Members' own characters (GET /api/characters, a stand-in here): drawn on the player list and the player's page;
	// anyone not in the answer, and everyone when it or a picture can't be read, stays as the page was built.
	{
		const look = { face: "05", skin: "5", hair: "wolf", eye: "happy", brow: "arch", glasses: "horn-1", kit: "blue", socks: "match", boots: "volt", ears: "gold", number: 10, band: false };
		const photos = JSON.parse(fs.readFileSync(new URL("../src/data/player-photos.json", import.meta.url)));
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
		let answer = { status: 200, json: { characters: {} } }, pictures = true;
		await context.route("**/*", async (route) => {
			const url = route.request().url();
			if (typeof pictures === "object" && /\/_astro\/.*\.webp$/.test(url)) await pictures;
			if (url === `${origin}/api/characters`) return route.fulfill(answer);
			return url.startsWith(origin) && (pictures || !/\/_astro\/.*\.webp$/.test(url)) ? route.continue() : route.abort();
		});
		const view = await context.newPage(), errors = [];
		view.on("pageerror", (e) => errors.push(e.message));
		/** Opens a page and waits until its drawings are done (or were tried). */
		const open = async (at) => { await view.goto(origin + at, { waitUntil: "networkidle" }); await view.waitForTimeout(150); };
		const circle = (id) => view.locator(`[data-league-panel]:not([hidden]) [data-character="${id}"]`);
		/** One pixel of a canvas, by its place from 0 to 1. */
		const at = (canvas, x, y) => canvas.evaluate((c, [px, py]) => [...c.getContext("2d").getImageData(Math.round(c.width * px), Math.round(c.height * py), 1, 1).data], [x, y]);
		await open("/players/");
		const ids = await view.locator("[data-league-panel]:not([hidden]) [data-character]").evaluateAll((all) => all.map((c) => c.dataset.character));
		const [mine, other] = ids.filter((id) => !photos[id]), built = await circle(other).innerHTML(), initials = await circle(mine).innerHTML();
		assert.ok(mine && other && initials.trim(), "two players shown by their initials");
		answer = { status: 200, json: { characters: { [mine]: look, "not-a-page": look, [other]: { ...look, skin: "9" } } } };
		await open("/players/");
		await circle(mine).locator("canvas").waitFor();
		assert.deepEqual([await view.locator("[data-character] canvas").count(), (await circle(mine).innerText()).trim(), await circle(other).innerHTML()], [1, "", built], "that player's circle alone");
		const [r, g, b, a] = await at(circle(mine).locator("canvas"), 0.36, 0.95);
		assert.ok(a === 255 && b > 120 && b > r + 60 && b > g, `the uniform shows in the circle: ${[r, g, b, a]}`);
		const box = await circle(mine).locator("canvas").boundingBox(), around = await circle(mine).boundingBox();
		assert.deepEqual([box.width, box.height], [around.width, around.height]);
		// Everyone with one, on a phone: a team's whole row is drawn as it comes near, the cards to swipe to included; another league's once it is opened.
		answer = { status: 200, json: { characters: Object.fromEntries(ids.map((id, i) => [id, { ...look, number: i }])) } };
		await view.setViewportSize({ width: 390, height: 800 });
		await open("/players/");
		const rows = view.locator("[data-league-panel]:not([hidden]) .pl-grid"), left = (row) => row.locator("[data-character]:not(:has(canvas))").count();
		for (const row of await rows.all()) {
			await row.scrollIntoViewIfNeeded();
			for (let i = 0; i < 100 && await left(row); i++) await view.waitForTimeout(50);
			assert.equal(await left(row), 0, "a team's whole row");
		}
		assert.equal(await view.locator("[data-league-panel][hidden] canvas").count(), 0, "not the leagues out of sight");
		await view.setViewportSize({ width: 1280, height: 900 });
		answer = { status: 200, json: { characters: { [mine]: look, [other]: { ...look, skin: "9" } } } };
		// Their own page: the whole figure in place of the circle, on a computer and a small phone.
		for (const width of [1280, 320]) {
			await view.setViewportSize({ width, height: 800 });
			await open(`/players/${mine}/`);
			const head = view.locator(".pp-head"), figure = head.locator("canvas.pp-figure");
			assert.deepEqual([await figure.isVisible(), await head.locator(".pp-avatar").isVisible(), await head.evaluate((h) => h.classList.contains("has-figure"))], [true, false, true]);
			const f = await figure.boundingBox(), name = await head.locator(".pp-name").boundingBox();
			assert.ok(Math.abs(f.width / f.height - 647 / 1579) < 0.01 && f.height >= 200 && name.x > f.x + f.width, `beside the name at ${width}px`);
			assert.ok((await at(figure, 0.5, 0.5))[3] === 255 && (await at(figure, 0.02, 0.9))[3] === 0);
			assert.ok(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `fits at ${width}px`);
			for (const link of await head.locator(".pp-wrapped").all()) assert.equal(await link.evaluate((l) => l.parentElement.className), "pp-head-text");
		}
		// Someone whose codes this page doesn't know; no answer; an answer that is no JSON; a picture that doesn't load: as built.
		const asBuilt = async (id, why) => {
			await open(`/players/${id}/`);
			assert.deepEqual([await view.locator("canvas.pp-figure").isVisible(), await view.locator(".pp-avatar").isVisible(), await view.locator(".pp-head").evaluate((h) => h.classList.contains("has-figure"))], [false, true, false], why);
		};
		await asBuilt(other, "codes not known here");
		pictures = false; await asBuilt(mine, "no pictures");
		// Pictures that are slow, or never come: the circle stays, in a header already as high as it will be; then the figure.
		for (const width of [1280, 320]) {
			await view.setViewportSize({ width, height: 800 });
			let letGo; pictures = new Promise((r) => { letGo = r; });
			await view.goto(`${origin}/players/${mine}/`);
			await view.locator(".pp-head.is-coming").waitFor();
			assert.deepEqual([await view.locator("canvas.pp-figure").isVisible(), await view.locator(".pp-avatar").isVisible()], [false, true], "still the circle");
			const high = () => view.locator(".pp-head").evaluate((h) => h.offsetHeight), before = await high();
			letGo();
			await view.locator("canvas.pp-figure").waitFor();
			assert.deepEqual([await view.locator(".pp-avatar").isVisible(), await high()], [false, before], `nothing below moves again at ${width}px`);
		}
		await view.setViewportSize({ width: 1280, height: 800 });
		pictures = false;
		await open("/players/");
		assert.equal(await circle(mine).innerHTML(), initials);
		pictures = true;
		for (answer of [{ status: 200, json: { characters: { [mine]: { ...look, extra: 1 }, [other]: null } } }, { status: 503, json: { unavailable: true } }, { status: 200, body: "<html>" }, { status: 200, json: {} }]) await asBuilt(mine, JSON.stringify(answer));
		// A picture the page was built with (player-photos.json) stays until the saved one is drawn over it.
		for (const [id, photo] of Object.entries(photos).filter(([, p]) => p.figure)) {
			await open(`/players/${id}/`);
			assert.equal(await view.locator("img.pp-figure").isVisible(), true, photo.figure);
			answer = { status: 200, json: { characters: { [id]: look } } };
			await open(`/players/${id}/`);
			assert.deepEqual([await view.locator("img.pp-figure").isVisible(), await view.locator("canvas.pp-figure").isVisible()], [false, true]);
		}
		assert.deepEqual(errors, []);
		await context.close();
		console.log("ok - members' own characters on the player list and the player's page");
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
console.log(`${PAGES.length * 2 + 5} checks passed`);
