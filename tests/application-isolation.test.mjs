// Application A stays a local preview: nothing of it in the production build, no
// network or storage in its code, and the live recruiting page and settings untouched.
// The dist/ checks need a fresh `npm run build` first (skipped without dist/).
// Run: node --test tests/application-isolation.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");
const APP_FILES = [
	"src/lib/application/forms.js",
	"src/lib/application/validate.js",
	"src/components/application/ApplicationForm.astro",
	"src/components/application/ApplicationQuestion.astro",
	"src/pages/apply-preview/[form].astro",
];

function walk(dir) {
	return readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		return statSync(p).isDirectory() ? walk(p) : [p];
	});
}

test("the preview page exists only under astro dev", () => {
	const page = read("src/pages/apply-preview/[form].astro");
	assert.match(page, /export function getStaticPaths\(\) \{\s*if \(!import\.meta\.env\.DEV\) return \[\];/);
	assert.match(page, /import\.meta\.env\.DEV \? \(await import\("\.\.\/\.\.\/components\/application\/ApplicationForm\.astro"\)\)\.default : null/);
	assert.doesNotMatch(page, /^import ApplicationForm/m, "no static import (it would ship the form's script and styles)");
	assert.match(page, /noindex/);
	assert.match(page, /analytics=\{false\}/);
});

test("no network, storage, console or real submit in the application code", () => {
	for (const f of APP_FILES) {
		const src = read(f).replace(/^\s*\/\/.*$/gm, "");
		assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie|console\.|navigator\.clipboard/, f);
		assert.doesNotMatch(src, /\baction=|formaction=|type="submit"/, f);
	}
	const form = read("src/components/application/ApplicationForm.astro");
	assert.match(form, /<form class="app-form" method="dialog" novalidate autocomplete="off" data-form hidden>/);
	assert.match(form, /f\.addEventListener\("submit", function \(e\) \{ e\.preventDefault\(\); \}\);/);
	const q = read("src/components/application/ApplicationQuestion.astro");
	for (const tag of q.match(/<(input|textarea)\b[^>]*>/g)) {
		if (/type=\{?"?(radio|checkbox)/.test(tag) || /type=\{q\.type === "single"/.test(tag)) continue;
		assert.match(tag, /autocomplete="off"/, tag);
	}
});

test("BaseLayout keeps analytics on by default", () => {
	const layout = read("src/layouts/BaseLayout.astro");
	assert.match(layout, /analytics = true,/);
	assert.match(layout, /\{analytics && <script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-ZKK1G0QSJ8"><\/script>\}/);
	assert.equal((layout.match(/analytics=\{false\}/g) ?? []).length, 0);
	const pages = walk(join(root, "src/pages")).filter((p) => p.endsWith(".astro") && !p.includes("apply-preview"));
	for (const p of pages) assert.doesNotMatch(readFileSync(p, "utf8"), /analytics=\{false\}/, p);
});

const dist = join(root, "dist");
test("production build: no preview page, form text or form code", { skip: !existsSync(dist) && "no dist/ (run npm run build)" }, () => {
	const files = walk(dist);
	assert.equal(files.some((f) => f.includes("apply-preview")), false);
	const markers = ["apply-preview", "data-application", "LOCAL-TEST", "Why would you like to join KICKS?", "KICKS에 지원하는 이유를 알려주세요", "open_field_absence_reason", "SP27-draft-1", "Little to no experience"];
	for (const f of files.filter((f) => /\.(html|js|css|xml|json|txt)$/.test(f))) {
		const text = readFileSync(f, "utf8");
		for (const m of markers) assert.equal(text.includes(m), false, `${m} in ${f}`);
	}
	const sitemap = readFileSync(join(dist, "sitemap.xml"), "utf8");
	assert.doesNotMatch(sitemap, /apply/);
	assert.match(readFileSync(join(dist, "index.html"), "utf8"), /googletagmanager\.com\/gtag\/js\?id=G-ZKK1G0QSJ8/, "live pages keep analytics");
	assert.match(readFileSync(join(dist, "join/index.html"), "utf8"), /docs\.google\.com\/forms/, "Join still links the Google Forms");
});

function mainRef() {
	try {
		return execFileSync("git", ["merge-base", "HEAD", "main"], { cwd: root, encoding: "utf8" }).trim();
	} catch {
		return null;
	}
}
const base = mainRef();
test("live recruiting, APIs, settings and other systems unchanged since main", { skip: !base && "no git main" }, () => {
	const untouched = [
		"src/pages/join.astro", "src/data/recruitment.json", "worker", "functions", "wrangler.jsonc", "wrangler.league-test.jsonc",
		"wrangler.members-test.jsonc", "migrations", "migrations-league", "migrations-finance", "migrations-members", ".github",
		"package.json", "package-lock.json", "astro.config.mjs", "src/lib/members", "src/lib/league-writes.js", "src/pages/admin",
		"src/components/Header.astro", "src/components/Footer.astro",
	];
	const changed = execFileSync("git", ["diff", "--name-only", base, "--", ...untouched], { cwd: root, encoding: "utf8" }).trim();
	assert.equal(changed, "", `changed: ${changed}`);
	const all = execFileSync("git", ["diff", "--name-only", base], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const allowed = new Set([...APP_FILES, "src/layouts/BaseLayout.astro", "AGENTS.md", "tests/application-forms.test.mjs", "tests/application-isolation.test.mjs", "tests/application.browser.mjs"]);
	for (const f of [...all, ...untracked]) assert.ok(allowed.has(f), `outside the approved files: ${f}`);
});
