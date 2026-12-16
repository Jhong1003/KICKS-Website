// Application A stays a local preview and Application B-1 (the server side) stays local:
// nothing of either in the production build or the live Worker, no network or storage
// in the form code, and the live recruiting page and settings untouched.
// The dist/ checks need a fresh `npm run build` first (skipped without dist/); the
// Worker bundle check (d1/worker_bundle_check.mjs, wrangler deploy --dry-run, nothing
// uploaded) runs with them unless RECRUIT_BUNDLE_CHECK=0.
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

/** Application B-1: the server side, run only by the local-only Worker and the tests. */
const B1_FILES = [
	"migrations-members/0002_recruitment.sql",
	"src/lib/application/definition.js",
	"src/lib/application/submit.js",
	"functions/api/recruit.js",
	"d1/recruit_local_worker.mjs",
	"wrangler.recruit-test.jsonc",
	"d1/recruit_concurrency_test.mjs",
	"d1/worker_bundle_check.mjs",
	"tests/application-definition.test.mjs",
	"tests/application-submit.test.mjs",
	"d1/local_guard.mjs",
	"tests/local-guard.test.mjs",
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

test("B-1 server code: no route on the live Worker, no built-in Turnstile, no direct network, storage or logging", () => {
	assert.doesNotMatch(read("worker/index.js"), /recruit/);
	assert.doesNotMatch(read("wrangler.jsonc"), /recruit|MEMBERS_DB/);
	for (const f of ["src/lib/application/definition.js", "src/lib/application/submit.js", "functions/api/recruit.js"]) {
		const src = read(f).replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
		assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|console\.|process\.env|TURNSTILE_SECRET|1x0000000000000000000000000000000AA/, f);
	}
	const recruit = read("functions/api/recruit.js");
	assert.match(recruit, /typeof deps\.verifyTurnstile !== "function"\) return json\(\{ ok: false, code: "unavailable" \}, 503\)/, "no verifier passed in: nothing accepted");
	assert.doesNotMatch(recruit, /standIn|"pass"/, "the stand-in lives only in the local Worker");
	assert.match(read("d1/recruit_local_worker.mjs"), /if \(!LOOPBACK\.has\(url\.hostname\)\) return new Response\("local test only", \{ status: 403 \}\);/);
	const submit = read("src/lib/application/submit.js");
	assert.doesNotMatch(submit, /\/api\/recruit\/delete|deleteSubmission\(request/, "no HTTP route for deleting");
	assert.doesNotMatch(recruit, /delete/i, "the HTTP layer has no delete");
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
	const markers = ["apply-preview", "data-application", "LOCAL-TEST", "Why would you like to join KICKS?", "KICKS에 지원하는 이유를 알려주세요", "open_field_absence_reason", "SP27-draft-1", "Little to no experience",
		"/api/recruit", "X-Kicks-Recruit", "submission_requests", "kicks-recruit-fp-v1"];
	for (const f of files.filter((f) => /\.(html|js|css|xml|json|txt)$/.test(f))) {
		const text = readFileSync(f, "utf8");
		for (const m of markers) assert.equal(text.includes(m), false, `${m} in ${f}`);
	}
	const sitemap = readFileSync(join(dist, "sitemap.xml"), "utf8");
	assert.doesNotMatch(sitemap, /apply/);
	assert.match(readFileSync(join(dist, "index.html"), "utf8"), /googletagmanager\.com\/gtag\/js\?id=G-ZKK1G0QSJ8/, "live pages keep analytics");
	assert.match(readFileSync(join(dist, "join/index.html"), "utf8"), /docs\.google\.com\/forms/, "Join still links the Google Forms");
});

test("live Worker bundle: no recruitment code (wrangler deploy --dry-run)", { skip: (!existsSync(dist) && "no dist/ (run npm run build)") || (process.env.RECRUIT_BUNDLE_CHECK === "0" && "RECRUIT_BUNDLE_CHECK=0"), timeout: 240000 }, () => {
	const out = execFileSync("node", ["d1/worker_bundle_check.mjs"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	assert.match(out, /ok {3}no recruitment files among the inputs/);
	assert.doesNotMatch(out, /FAIL/);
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
	// B-1 adds one file in functions/ and one in migrations-members/; nothing else there changes.
	const excluded = ["functions/api/recruit.js", "migrations-members/0002_recruitment.sql"].map((f) => `:(exclude)${f}`);
	const changed = execFileSync("git", ["diff", "--name-only", base, "--", ...untouched, ...excluded], { cwd: root, encoding: "utf8" }).trim();
	assert.equal(changed, "", `changed: ${changed}`);
	const all = execFileSync("git", ["diff", "--name-only", base], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const allowed = new Set([...APP_FILES, ...B1_FILES, "src/layouts/BaseLayout.astro", "AGENTS.md", "tests/application-forms.test.mjs", "tests/application-isolation.test.mjs", "tests/application.browser.mjs"]);
	for (const f of [...all, ...untracked]) assert.ok(allowed.has(f), `outside the approved files: ${f}`);
	const deleted = execFileSync("git", ["diff", "--name-only", "--diff-filter=D", base], { cwd: root, encoding: "utf8" }).trim();
	assert.equal(deleted, "", "no file removed");
});
