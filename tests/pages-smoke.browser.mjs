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
console.log(`${PAGES.length * 2 + 4} checks passed`);
