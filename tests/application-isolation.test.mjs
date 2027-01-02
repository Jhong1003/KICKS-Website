// The members, recruiting and recovery code on the live site (launch step E): the pages
// are built for kicksuiuc.com without the local stand-in switches, the live Worker routes
// the APIs through worker/members.js with no stand-ins, the live config names only the
// live members database, no form code keeps anything in the browser or talks to anything
// but its own API and the Turnstile script, and /join opens the site's own forms (step H).
// The dist/ checks need a fresh `npm run build` first (skipped without dist/); the
// Worker bundle check (d1/worker_bundle_check.mjs, wrangler deploy --dry-run, nothing
// uploaded) runs with them unless RECRUIT_BUNDLE_CHECK=0.
// Run: node --test tests/application-isolation.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ACTIONS } from "../src/lib/members/authz.js";
import { managerCard, playerCard } from "../src/lib/join-status.js";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");
const APP_FILES = [
	"src/lib/application/forms.js",
	"src/lib/application/validate.js",
	"src/components/application/ApplicationForm.astro",
	"src/lib/application/render.js",
	"src/lib/application/client.js",
	"src/pages/apply-preview/[form].astro",
];
/** Application B-2 additions besides the page code above. */
const B2_FILES = ["d1/recruit_dev.mjs", "tests/application-client.test.mjs", "tests/application-b2.browser.mjs"];
/** Files B-2 removes: the per-question component (the browser draws the questions now). */
const B2_REMOVED = ["src/components/application/ApplicationQuestion.astro"];
/** The members' characters as an API of their own: written into the player pages now (functions/players.js). */
const JOIN_MEMBER_REMOVED = ["functions/api/characters.js",
	"src/assets/character/hair-wolf-back.webp", "src/assets/character/hair-wolf-front.webp"]; // every hair is drawn in the same three layers now

/** Recruitment Admin-1: the admin API and page (local only) and the two new permission actions. */
const ADMIN1_FILES = [
	"src/lib/application/admin.js",
	"functions/api/recruit-admin.js",
	"src/pages/admin/recruitment/[...page].astro",
	"src/lib/members/authz.js",
	"tests/recruit-admin.test.mjs",
	"tests/recruit-admin.browser.mjs",
];

/** Recruitment Admin-2: evaluations, contacts and selection records (local only). */
const ADMIN2_FILES = [
	"migrations-members/0003_selection.sql",
	"src/lib/application/selection.js",
	"src/lib/application/criteria.js",
	"tests/recruit-selection.test.mjs",
	"tests/recruit-selection.browser.mjs",
	"tests/application-submit.test.mjs",
];

/** Recruitment Admin-3: staff intake, corrections, links, withdrawals, retention dates (local only). */
const ADMIN3_FILES = [
	"migrations-members/0004_intake.sql",
	"src/lib/application/intake.js",
	"tests/recruit-intake.test.mjs",
	"tests/recruit-intake.browser.mjs",
];

/** Staff operations (president only, local only): the operations API, its migration and tests. */
const STAFF_OPS_FILES = [
	"migrations-members/0005_staff_ops.sql",
	"src/lib/members/ops.js",
	"src/lib/members/writes.js",
	"functions/api/members-admin.js",
	"tests/staff-ops.test.mjs",
	"tests/staff-ops.browser.mjs",
];

/** The first president and recovery (local only): its API, rules, migration, page and tests. */
const RECOVERY_FILES = [
	"migrations-members/0007_recovery.sql",
	"src/lib/members/recovery.js",
	"functions/api/members-recovery.js",
	"src/pages/admin/recovery/[...page].astro",
	"tests/members-recovery.test.mjs",
	"tests/members-recovery.browser.mjs",
];
// Removing evaluation and contact records after the retention date: one migration, its
// tests, and one president-only action in authz.js (the code goes into intake.js,
// selection.js, submit.js, recruit-admin.js and the recruiting page, already listed).
const RECORDS_FILES = [
	"migrations-members/0008_record_deletions.sql",
	"tests/recruit-records.test.mjs",
	// Deleting applications from the retention list: the semester's activity end (0012).
	"migrations-members/0012_activity_periods.sql",
	"tests/recruit-retention.test.mjs",
];
// Applying the kept deletion lists again after a restore: a library and a command-line
// tool that write SQL files (never run against anything here), and the backup check.
const RESTORE_FILES = [
	"src/lib/members/restore.js",
	"d1/members_restore.mjs",
	"scripts/backup/verify_restore.py",
	"tests/members-restore.test.mjs",
	"tests/test_backup_scripts.py",
];
// The members test environment (members-test.kicksuiuc.com): its own Worker config and
// entry point, a guard run before every command, a second Astro config that builds the
// dev-only screens into dist-members-test/, and the flag those screens read. The live
// Worker, wrangler.jsonc, astro.config.mjs and dist/ stay as they are.
const TEST_ENV_FILES = [
	"wrangler.members-test-remote.jsonc",
	"d1/members_test_worker.mjs",
	"d1/remote_test_guard.mjs",
	"d1/login_probe.mjs",
	"d1/login_session_probe.mjs",
	"astro.members-test.config.mjs",
	"src/lib/members/test-build.js",
	"src/pages/apply-preview/[form].astro",
	"src/pages/admin/recovery/[...page].astro",
	"src/pages/admin/recruitment/[...page].astro",
	".gitignore",
	"tests/members-test-env.test.mjs",
];

// Launch step E: the live Worker routes the members APIs (worker/members.js), the live
// config names the live members database, Access audiences, Turnstile site key and a
// submit rate limit, the live Astro config builds the screens, robots.txt keeps them out
// of search. Nothing else outside the members code changes.
// Step H: /join opens the site's own forms.
/** Receipt e-mail (Application C): its migration, sender and tests. */
const RECEIPT_FILES = [
	"migrations-members/0006_receipt_mail.sql",
	"src/lib/application/receipt-mail.js",
	"tests/receipt-mail.test.mjs",
];

// The returning player form's own switch (0024), and what /join says while only it is open.
const JOIN_SWITCH_FILES = [
	"src/pages/join.astro", "src/data/recruitment.json", "src/lib/join-status.js", "tests/join-status.test.mjs",
	"src/lib/application/windows.js", "migrations-members/0024_returning_player_window.sql", "docs/site-maintenance.md",
];
const LIVE_CONNECT_FILES = [
	...JOIN_SWITCH_FILES,
	"worker/index.js",
	"worker/members.js",
	"wrangler.jsonc",
	"astro.config.mjs",
	"public/robots.txt",
	"d1/worker_bundle_check.mjs",
	"tests/members-live.test.mjs",
	"tests/members-test-env.test.mjs",
	"tests/local-guard.test.mjs",
	"tests/worker.test.mjs",
	"src/components/application/ApplicationForm.astro",
];

/**
 * Own Google sign-in, step 1: one migration, the sign-in rules and route, the OIDC
 * library (jose) and the tests. It reads the members rows but changes no permission.
 */
const LOGIN_FILES = [
	"migrations-members/0009_login.sql",
	"src/lib/members/login.js",
	"functions/api/auth.js",
	"package.json",
	"package-lock.json",
	"tests/members-login.test.mjs",
	// Step 2: the staff and recruiting APIs take the session; the audit read keeps the checked member.
	"functions/api/members-admin.js",
	"functions/api/recruit-admin.js",
	"src/lib/members/audit.js",
	"tests/members-authz.test.mjs",
	// Finance takes the session: rights from the members rows (H, V, TR), void the president's.
	"functions/api/finance.js",
	"src/pages/admin/finance.astro",
	"tests/finance-api.test.mjs",
	// League records take the session: H/MD owner (확정), MM manager.
	"functions/api/league.js",
	// Staff screens offer the own Google sign-in when it is on.
	"src/pages/admin/index.astro",
	"src/pages/staff/index.astro",
	// The league and finance screens share that sign-in link.
	"src/lib/staff-signin.js",
	// No web recovery on the live site: the president's SQL keys instead.
	"d1/members_runbook.mjs",
	"tests/members-runbook.test.mjs",
	"docs/members-runbook.md",
	"tests/recruit-records.test.mjs",
	"tests/receipt-mail.test.mjs",
	"tests/test_backup_scripts.py",
];

/**
 * Ordinary members joining (Foundation B): step 1, one migration, its rules and tests; step 2,
 * the president's 회원 tab (routes in members-admin.js) with its made-up local data and tests;
 * step 3, the members' page /my/ with its part of auth.js, behind the MEMBER_JOIN switch;
 * step 4, the member's own record (functions/api/my.js), behind the same switch.
 */
const JOIN_MEMBER_FILES = [
	"migrations-members/0010_member_players.sql",
	"src/lib/members/join.js",
	"tests/members-join.test.mjs",
	// One-time join links for accepted players: one table, its rules; routes in auth.js and recruit-admin.js.
	"migrations-members/0025_join_invites.sql",
	"src/lib/members/invite.js",
	"tests/members-invite.test.mjs",
	"src/components/admin/MembersTab.astro",
	"d1/local_members.mjs",
	"tests/members-tab.browser.mjs",
	"src/pages/my.astro",
	"src/components/Header.astro", // My KICKS in the menu
	"tests/pages-smoke.browser.mjs",
	"tests/members-signup.test.mjs",
	"tests/members-signup.browser.mjs",
	"functions/api/my.js",
	"tests/members-record.test.mjs",
	"tests/worker.test.mjs",
	"src/pages/privacy.astro",
	"public/robots.txt",
	"wrangler.jsonc",
	// My KICKS screens (home, match day, season, member benefits), behind the same switch.
	"migrations-members/0011_rsvp.sql",
	"src/lib/my-app.ts",
	"src/pages/benefits/index.astro",
	// What an ended offer says, on /benefits/ and on /my/.
	"src/lib/perks.js",
	"src/data/perks.json",
	"docs/member-perks.md",
	"functions/api/perks.js", // the coupon log, shared with /api/my/perk
	"tests/perks.test.mjs",
	"tests/members-my.browser.mjs",
	// 정산 (agenda 8-1): the member's dues, club charges and settlement shares, and 송금했어요.
	"src/lib/my-settle.js",
	"tests/my-settle.test.mjs",
	"tests/my-settle.browser.mjs",
	// 내 캐릭터 만들기: the parts a member picked; once saved, drawn on the public player pages.
	"functions/players.js",
	"src/lib/past-managers.js",
	"src/data/past-managers.json", // who had a role before the 운영진 tab
	"src/data/player-photos.json", // the older drawing: for link previews only
	"src/lib/player-photos.ts",
	"scripts/make_og.mjs",
	"src/pages/players.astro",
	"src/pages/players/[id].astro",
	"src/pages/hall-of-fame.astro", // winners and the champions' captain, with their trophies
	"src/lib/hall-of-fame.ts",
	"src/components/Trophy.astro",
	"tests/trophies.test.mjs",
	"migrations-members/0020_member_characters.sql",
	"migrations-members/0021_member_originals.sql",
	"migrations-members/0022_character_outfit.sql",
	"migrations-members/0023_character_mouth_hair.sql",
	"migrations-members/0026_member_managers.sql",
	"migrations-members/0027_manager_options.sql",
	"src/data/team-kits.json", // which uniform each team wears, and the vest numbers
	"d1/new_league.py", // reminds of it when a new league is made
	"README.md", // and so does the new league checklist
	"d1/leagues/SP27-L1.json", // 팀B's colour follows its uniform
	"src/lib/my-character.js",
	"src/styles/character.css",
	"scripts/make_character_parts.mjs",
	"tests/my-character.browser.mjs",
	"docs/finance.md", // the treasurer's runbook line on members' 송금했어요
	// The small uniform before a team's name: the same in My KICKS as on the public league pages.
	"src/lib/team-mark.js",
	"src/lib/leagues.ts",
	"src/components/TeamMark.astro",
	"src/components/LeagueStatusBanner.astro",
	"src/components/LeagueView.astro",
	"src/components/StandingsTable.astro",
	"src/components/WeeklyResults.astro",
	"src/pages/index.astro",
	"src/pages/league/[league]/scenarios.astro",
	"src/pages/league/[league]/team/[team].astro",
	"src/styles/shell.css",
	"tests/team-mark.test.mjs",
	"tests/league-ui.browser.mjs",
];

/** The staff page (/staff/): each role's work list, over the members database. */
const STAFF_BOARD_FILES = [
	"migrations-members/0013_staff_board.sql",
	"migrations-members/0014_staff_decisions.sql",
	"migrations-members/0015_staff_polls.sql",
	"migrations-members/0016_staff_meetings.sql",
	"migrations-members/0017_staff_settled.sql",
	"migrations-members/0018_staff_events.sql",
	// 정산 (agenda 8-1): staff members' own settlements, apart from the club ledger.
	"migrations-members/0019_staff_settlements.sql",
	"src/lib/staff/settle.js",
	"src/lib/staff/settle-screen.ts",
	"src/lib/settle/split.js",
	"tests/staff-settle.test.mjs",
	"tests/staff-settle.browser.mjs",
	"src/lib/staff/board.js",
	"src/lib/staff/app.ts",
	"functions/api/staff.js",
	"src/pages/staff/index.astro",
	"worker/index.js",
	"wrangler.jsonc",
	"d1/recruit_local_worker.mjs",
	"tests/staff-board.test.mjs",
	"tests/staff-board.browser.mjs",
	"tests/worker.test.mjs",
	"tests/members-test-env.test.mjs",
];

/** Staff page stage 3: the admin screens shown inside /staff/. The recruiting page only gains
 * BaseLayout's `embeddable` (no site chrome when framed by /staff/); `_headers` lets only this
 * site frame /admin/*; shell.css holds the rule that hides the chrome. */
const STAFF_TOOLS_FILES = [
	"public/_headers",
	"src/styles/shell.css",
	"src/pages/admin/index.astro",
	"src/pages/admin/finance.astro",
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

test("the application pages: built for a server (test or live) or astro dev, preview tools only under astro dev", () => {
	const page = read("src/pages/apply-preview/[form].astro");
	assert.match(page, /export function getStaticPaths\(\) \{\s*if \(!import\.meta\.env\.DEV && !MEMBERS_SERVER_BUILD\) return \[\];/);
	assert.match(page, /import \{ MEMBERS_TEST_BUILD, MEMBERS_SERVER_BUILD, MEMBERS_SITEKEY \} from "(\.\.\/)+lib\/members\/test-build\.js";/);
	assert.match(page, /\{!MEMBERS_SERVER_BUILD && <details class="preview-tools">/, "state switches only under astro dev");
	assert.match(page, /: !MEMBERS_SERVER_BUILD && <Fragment>/, "preview banners only under astro dev");
	assert.match(page, /allowPreview=\{!MEMBERS_SERVER_BUILD\}/, "a built page never falls back to the built-in preview");
	assert.match(page, /turnstileSitekey=\{MEMBERS_SITEKEY \?\? TURNSTILE_TEST_SITEKEY\}/);
	assert.match(page, /if \(MEMBERS_SERVER_BUILD && !MEMBERS_SITEKEY\) throw new Error/, "a built page never uses the test key");
	assert.match(read("astro.config.mjs"), /if \(typeof sitekey !== 'string' \|\| !\/\^0x\[0-9A-Za-z_-\]\{10,\}\$\/\.test\(sitekey\)\) throw new Error/, "the live build stops without a real site key");
	assert.match(page, /noindex/);
	assert.match(page, /analytics=\{false\}/);
	const form = read("src/components/application/ApplicationForm.astro");
	assert.match(form, /loaded\.kind === "absent" && root\.dataset\.allowPreview === "1"/);
	assert.match(form, /\{allowPreview && <div data-local-receipt hidden>/);
	const flags = read("src/lib/members/test-build.js");
	assert.match(flags, /export const MEMBERS_LIVE_BUILD = !import\.meta\.env\.DEV && !MEMBERS_TEST_BUILD && typeof __KICKS_MEMBERS_LIVE__ !== "undefined" && __KICKS_MEMBERS_LIVE__ === true;/);
	assert.match(flags, /export const MEMBERS_SERVER_BUILD = MEMBERS_TEST_BUILD \|\| MEMBERS_LIVE_BUILD;/);
});
test("the application page: no storage, no console, no real form submit; network only to /api/recruit and the Turnstile script", () => {
	for (const f of APP_FILES) {
		const src = read(f).replace(/^\s*(\/\/|\*).*$/gm, "");
		assert.doesNotMatch(src, /XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie|console\.|navigator\.clipboard/, f);
		assert.doesNotMatch(src, /\baction=|formaction=|type="submit"/, f);
		if (!f.endsWith("client.js") && !f.endsWith("ApplicationForm.astro")) assert.doesNotMatch(src, /\bfetch\s*\(|fetch\.bind/, f);
	}
	const client = read("src/lib/application/client.js").replace(/^\s*(\/\/|\*).*$/gm, "");
	assert.doesNotMatch(client, /https?:\/\//, "client.js: same-origin paths only");
	assert.deepEqual([...client.matchAll(/fetchImpl\(\s*([^,]+),/g)].map((m) => m[1].trim()).sort(), ["SUBMIT_PATH", "`${FORM_PATH}?season=${encodeURIComponent(season)}&form=${encodeURIComponent(form)}`"]);
	assert.doesNotMatch(client, /\bfetch\s*\(/, "client.js uses only the fetch it is given");
	const form = read("src/components/application/ApplicationForm.astro").replace(/^\s*(\/\/|\*).*$/gm, "");
	assert.deepEqual([...form.matchAll(/https?:\/\/[^"'`\s]+/g)].map((m) => m[0]), ["https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"], "the only outside address: Turnstile's script");
	assert.match(form, /<form class="app-form" method="dialog" novalidate autocomplete="off" data-form hidden>/);
	assert.match(form, /f\.addEventListener\("submit", function \(e\) \{ e\.preventDefault\(\); \}\);/);
	const render = read("src/lib/application/render.js");
	const inputs = render.match(/el\("(input|textarea)", \{(?:[^{}]|\$\{[^}]*\})*\}/g);
	assert.ok(inputs.length >= 6);
	for (const tag of inputs) {
		if (/type: (q\.type === "single" \? "radio" : "checkbox"|"radio"|"checkbox")/.test(tag)) continue;
		assert.match(tag, /autocomplete: "off"/, tag);
	}
	const page = read("src/pages/apply-preview/[form].astro");
	assert.match(page, /const TURNSTILE_TEST_SITEKEY = "1x00000000000000000000AA";/, "only Cloudflare's public test site key");
	for (const f of B2_REMOVED) assert.equal(existsSync(join(root, f)), false, f);
});

test("B-1 server code: routed only through worker/members.js, no built-in Turnstile, no direct network, storage or logging", () => {
	const index = read("worker/index.js");
	assert.match(index, /import \{ handleMembers, isMembersPath \} from '\.\/members\.js';/);
	assert.doesNotMatch(index.replace(/^import .*$/gm, ""), /recruit/, "no recruiting handler in index.js itself");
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

test("the live members routes: same order as the test Worker, real Access and Siteverify, no stand-ins", () => {
	const live = read("worker/members.js");
	const order = (src) => [...src.matchAll(/^\s*if \(p(?: === "[^"]+"|\.startsWith\("[^"]+"\))\) return (handle\w+)\(/gm)].map((m) => m[0].trim());
	const test = read("d1/members_test_worker.mjs");
	// Neither has web recovery (d1/members_runbook.mjs instead); the filter only guards against it coming back on one side.
	const noRecovery = (l) => !l.includes('"/api/")') && !l.includes("/api/members/recovery/") && !l.includes("/api/recruit/admin/claim");
	assert.deepEqual(order(live), order(test).filter(noRecovery), "same routes, same order, same handlers");
	assert.doesNotMatch(live, /members-recovery|handleClaim|handleMembersRecovery/, "no web recovery on the live site");
	assert.match(live, /expectedHostname: LIVE_HOSTS/);
	assert.match(live, /export const LIVE_HOSTS = \["kicksuiuc\.com", "www\.kicksuiuc\.com"\];/);
	assert.match(live, /if \(typeof env\.TURNSTILE_SECRET !== "string" \|\| !env\.TURNSTILE_SECRET\) return undefined;/, "no secret: nothing accepted");
	assert.doesNotMatch(live.replace(/^\s*(\/\/|\*).*$/gm, ""), /kicks-local|LEAGUE_DEV_EMAIL|signedInEmail|recoveryUntil|roleSeason|DUMMY|1x0000|localhost|127\.0\.0\.1|console\.|process\.env|cookie/i, "no stand-in, no request-chosen identity or opening");
	assert.match(live, /out\.headers\.set\("X-Robots-Tag", "noindex, nofollow"\);/);
	const index = read("worker/index.js");
	assert.ok(index.indexOf("isMembersPath(pathname)") > index.indexOf("/api/finance"), "existing routes first, unchanged");
});
test("the recruiting admin page and API: built without the local switch, no stand-in sign-in in the API", () => {
	const page = read("src/pages/admin/recruitment/[...page].astro");
	assert.match(page, /export function getStaticPaths\(\) \{\s*if \(!import\.meta\.env\.DEV && !MEMBERS_SERVER_BUILD\) return \[\];/);
	assert.match(page, /\{!MEMBERS_SERVER_BUILD && \(\s*<Fragment>\s*<div class="ra-local">/, "the made-up sign-in switch only under astro dev");
	assert.match(page, /noindex analytics=\{false\}/);
	assert.doesNotMatch(page, /localStorage|sessionStorage|console\.|innerHTML/, "nothing kept in the browser, text set as text");
	assert.deepEqual([...page.matchAll(/\bfetch\(([^,]+),/g)].map((m) => m[1].trim()), ["API + path", '"/api/auth/me"', "MEMBERS_API + path"], "its only requests: its own two APIs and whether the own sign-in is on");
	assert.match(page, /const API = "\/api\/recruit\/admin\/";/);
	assert.match(page, /const MEMBERS_API = "\/api\/members\/admin\/";/);
	assert.match(page, /<script is:inline>/);
	assert.match(page, /<style is:inline>/, "bundled styles would leave a stray CSS file in dist/");
	for (const f of ["functions/api/recruit-admin.js", "functions/api/members-admin.js", "functions/api/members-recovery.js"]) {
		assert.doesNotMatch(read(f), /\bfetch\s*\(|console\.|process\.env|localStorage|kicks-local-as|example\.test/, f);
	}
	for (const f of ["src/lib/application/admin.js", "src/lib/application/selection.js", "src/lib/application/criteria.js", "src/lib/application/intake.js", "src/lib/members/ops.js", "src/lib/members/writes.js", "src/lib/members/recovery.js"]) assert.doesNotMatch(read(f), /\bfetch\s*\(|console\.|process\.env/, f);
	const authz = execFileSync("git", ["diff", "--unified=0", base ?? "HEAD", "--", "src/lib/members/authz.js"], { cwd: root, encoding: "utf8" });
	// Only lines that grant an action count: a refactor of how rows are read adds none.
	const added = authz.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1).trim())
		.filter((l) => /^"[^"]+":\s*\{/.test(l) || /\broles\s*:/.test(l));
	// Narrowing only: two grants no code used (staff registration is members.ops, H only).
	const unusedRemoved = new Set(['-\t"members.register": { roles: ["H", "V"] },', '-\t"members.assign": { roles: ["H", "V"] },']);
	// Narrowing only (2026-12-22): an assignment also needs the rule's `withRole`, when it has one.
	unusedRemoved.add("-\tif (rule.assignment && actor.assignments.some((a) => a.kind === rule.assignment && scopeCovers(a.scope, target))) {");
	assert.match(read("src/lib/members/authz.js"), /if \(rule\.assignment && \(!rule\.withRole \|\| rule\.withRole\.some\(\(r\) => actor\.roles\.has\(r\)\)\)\n\t\t&& actor\.assignments\.some/, "the narrowed assignment check");
	// The operator's decision of 2026-12-22 (every staff member reads applications in full; every
	// recruiting change is the president's): these actions may change, and only to exactly this.
	const STAFF8 = ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"];
	const DECIDED = {
		"recruitment.window.manage": { roles: ["H"] }, "applications.academic.read": { roles: STAFF8 }, "applications.contacts.read": { roles: STAFF8 },
		"applications.manual_intake": { roles: ["H"] }, "applications.correct_merge": { roles: ["H"] }, "applications.withdraw": { roles: ["H"] },
		"evaluations.assign": { roles: ["H"] }, "evaluations.read_all": { roles: ["H"] }, "evaluations.correct": { roles: ["H"] }, "evaluations.finalize": { roles: ["H"] },
		"selection.contact_log.write": { roles: ["H"] }, "selection.leads.manage": { roles: ["H"] }, "selection.response.write": { roles: ["H"] },
		"recruitment.mail.manage": { roles: ["H"] },
		// Unchanged, pinned here so this list can't drift: still the president's or EB's alone.
		"applications.returning_opinions.read": { roles: ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"] }, "applications.delete": { roles: ["H"] }, "recruitment.form.edit": { roles: ["H"] },
		"selection.finalize": { roles: ["H"] }, "selection.propose": { roles: ["H"] }, "recruitment.mail.admin": { roles: ["H"] },
		"evaluations.write_own": { roles: [], assignment: "evaluator", withRole: ["H"] }, "evaluations.read_assigned": { roles: [], assignment: "evaluator", withRole: ["H"] },
	};
	for (const [action, rule] of Object.entries(DECIDED)) assert.deepEqual({ ...ACTIONS[action], roles: [...ACTIONS[action].roles] }, rule, action);
	const decidedLine = (l) => Object.keys(DECIDED).some((a) => l.includes(`"${a}":`));
	const removed = authz.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---") && !unusedRemoved.has(l) && !decidedLine(l) && !/^-\s*\/\//.test(l)); // comments don't grant
	assert.deepEqual(removed, [], "no existing permission changed");
	// Staff operations' one action is on main now (as Admin-3's is): a branch adds no
	// permission without updating this test. Record removal adds one, president-only.
	// The receipt e-mail actions are pinned in DECIDED above (both the president's since 2026-12-22).
	assert.deepEqual(added.filter((l) => l !== '"applications.records.delete": { roles: ["H"] },' && !decidedLine(l)
		&& l !== '"members.join.manage": { roles: ["H"] },'), [], "no other new permission since main");
	assert.match(read("src/lib/members/authz.js"), /^\s*"applications\.records\.delete": \{ roles: \["H"\] \},$/m, "record removal stays president-only");
	assert.match(read("src/lib/members/authz.js"), /^\s*"members\.ops": \{ roles: \["H"\] \},$/m, "staff operations stay president-only");
	assert.match(read("src/lib/members/authz.js"), /^\s*"members\.join\.manage": \{ roles: \["H"\] \},$/m, "join requests and player links are the president's");
	assert.match(read("src/lib/members/authz.js"), /^\s*"recruitment\.retention\.manage": \{ roles: \["H"\] \},$/m, "retention stays president-only");
});

test("the 회원 tab: the president's API only, nothing kept in the browser", () => {
	const tab = read("src/components/admin/MembersTab.astro");
	assert.doesNotMatch(tab, /localStorage|sessionStorage|console\.|innerHTML|document\.cookie/);
	assert.deepEqual([...tab.matchAll(/\bfetch\(([^,]+),/g)].map((m) => m[1].trim()), ["API + path"]);
	assert.match(tab, /const API = "\/api\/members\/admin\/";/);
	for (const f of ["join.js", "invite.js"]) assert.doesNotMatch(read(`src/lib/members/${f}`), /\bfetch\s*\(|console\.|process\.env/);
});

test("the members' page /my/: one way to ask to join, behind its switch; nothing kept in the browser", () => {
	for (const f of ["functions/api/members-admin.js", "functions/api/auth.js", "worker/index.js", "worker/members.js"]) {
		assert.doesNotMatch(read(f), /local_members|local-google/, f);
		if (f !== "functions/api/auth.js") assert.doesNotMatch(read(f), /startJoin|submitJoin/, f);
	}
	assert.match(read("src/lib/members/login.js"), /memberJoinOpen = \(env\) => env\?\.MEMBER_JOIN === "on";/);
	const page = read("src/pages/my.astro");
	assert.doesNotMatch(page, /localStorage|sessionStorage|console\.|innerHTML|document\.cookie/);
	// get(path) for the reads; settleWrite(path) only for 정산's report and withdraw.
	assert.deepEqual([...page.matchAll(/\bfetch\(([^,]+),/g)].map((m) => m[1].trim()), ["API", "path", "path", "path", '"/api/my/rsvp"', "API", '"/auth/logout"', '"/api/auth/invite"']);
	assert.deepEqual([...page.matchAll(/settleWrite\("([^"]+)"/g)].map((m) => m[1]), ["/api/my/settle/report", "/api/my/settle/withdraw"]);
	assert.deepEqual([...page.matchAll(/writeCharacter\("([^"]+)"/g)].map((m) => m[1]), ["/api/my/character/save", "/api/my/character/remove"]);
	for (const f of ["src/lib/my-app.ts", "src/lib/character/maker.ts", "src/lib/character/draw.ts"]) assert.doesNotMatch(read(f), /innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|fetch\(/, `${f}: drawn as text, asks nothing itself`);
	// The public player pages draw what they came with and ask for nothing; what is written into them never depends on who is asking.
	for (const f of ["src/lib/character/on-page.ts", "src/lib/character/pose.ts"]) assert.doesNotMatch(read(f), /\bfetch\(|innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|document\.cookie/, f);
	assert.doesNotMatch(read("functions/players.js"), /request\.headers\.get|[Cc]ookie|signedIn|login\.js|member_id|display_name|INSERT|UPDATE|DELETE/);
	assert.match(page, /noindex analytics=\{false\}/);
	// In the menu, where anyone it isn't open to reads "coming soon"; never in the sitemap.
	assert.equal(read("src/components/Header.astro").match(/href: "\/my"/g)?.length, 1);
	for (const f of ["src/components/Footer.astro", "src/pages/sitemap.xml.ts"]) assert.doesNotMatch(read(f), /["'`]\/my\b/, f);
});

test("the recovery page and API: built without the local switches, its own API only, closed by default, no role opens it", () => {
	const page = read("src/pages/admin/recovery/[...page].astro");
	assert.match(page, /export function getStaticPaths\(\) \{\s*\/\/[^\n]*\n\s*if \(!import\.meta\.env\.DEV && !MEMBERS_TEST_BUILD\) return \[\];/, "local and test site only");
	assert.match(page, /\{!MEMBERS_SERVER_BUILD && \(\s*<Fragment>\s*<div class="rc-local">/, "the made-up sign-in and opening switches only under astro dev");
	assert.match(page, /noindex analytics=\{false\}/);
	assert.doesNotMatch(page, /localStorage|sessionStorage|console\.|innerHTML/, "nothing kept in the browser but the local test cookies, text set as text");
	assert.deepEqual([...page.matchAll(/\bfetch\(([^,]+),/g)].map((m) => m[1].trim()), ["API + path"], "its only requests: its own API");
	assert.match(page, /const API = "\/api\/members\/recovery\/";/);
	assert.match(page, /<script is:inline>/);
	assert.match(page, /<style is:inline>/);
	const api = read("functions/api/members-recovery.js");
	assert.match(api, /recoveryOpen\(/, "closed unless opened");
	assert.match(api, /RECOVERY_ACCESS_AUD/, "its own Access app");
	assert.doesNotMatch(read("src/lib/members/authz.js"), /recover/i, "no role-based recovery permission");
	const liveVars = JSON.parse(read("wrangler.jsonc").replace(/^\s*\/\/.*$/gm, "")).vars;
	assert.equal("MEMBERS_RECOVERY_UNTIL" in liveVars, false, "the recovery path is never opened in the live config");
});

test("BaseLayout keeps analytics on by default", () => {
	const layout = read("src/layouts/BaseLayout.astro");
	assert.match(layout, /analytics = true,/);
	assert.match(layout, /\{analytics && <script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-ZKK1G0QSJ8"><\/script>\}/);
	assert.equal((layout.match(/analytics=\{false\}/g) ?? []).length, 0);
	const pages = walk(join(root, "src/pages")).filter((p) => p.endsWith(".astro") && !p.includes("apply-preview") && !p.includes("admin/recruitment") && !p.includes("admin/recovery") && !p.endsWith("/src/pages/my.astro") && !p.endsWith("/src/pages/staff/index.astro")
		// The league and finance screens are shown inside the staff page, which has none.
		&& !p.endsWith("/src/pages/admin/index.astro") && !p.endsWith("/src/pages/admin/finance.astro"));
	for (const p of pages) assert.doesNotMatch(readFileSync(p, "utf8"), /analytics=\{false\}/, p);
});

test("staff page stage 3: only this site frames the admin screens; they and the staff page send no analytics", () => {
	const headers = read("public/_headers");
	for (const path of ["/admin", "/admin/*"]) assert.match(headers, new RegExp(`^${path.replace("*", "\\*")}\n  Content-Security-Policy: frame-ancestors 'self'\n  X-Frame-Options: SAMEORIGIN$`, "m"), path);
	for (const path of ["/staff", "/staff/*"]) assert.match(headers, new RegExp(`^${path.replace("*", "\\*")}\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY$`, "m"), path);
	for (const p of ["src/pages/admin/index.astro", "src/pages/admin/finance.astro", "src/pages/admin/recruitment/[...page].astro"]) { assert.match(read(p), /<BaseLayout [^>]*analytics=\{false\}/, p); assert.match(read(p), /<BaseLayout [^>]* embeddable>/, p); }
	const built = join(root, "dist");
	if (!existsSync(built)) return;
	for (const p of ["admin/index.html", "admin/finance/index.html", "admin/recruitment/index.html", "staff/index.html"]) assert.doesNotMatch(readFileSync(join(built, p), "utf8"), /googletagmanager/, p);
});

const dist = join(root, "dist");
test("production build: the members screens without local switches or test text; /join on the site's own forms", { skip: !existsSync(dist) && "no dist/ (run npm run build)" }, () => {
	const files = walk(dist);
	for (const page of ["apply-preview/new-player/index.html", "apply-preview/new-manager/index.html", "apply-preview/returning-player/index.html", "apply-preview/returning-manager/index.html", "admin/recruitment/index.html"]) {
		const html = readFileSync(join(dist, page), "utf8");
		assert.match(html, /<meta name="robots" content="noindex/, `${page}: noindex`);
		assert.doesNotMatch(html, /googletagmanager/, `${page}: no analytics`);
	}
	const apply = readFileSync(join(dist, "apply-preview/new-player/index.html"), "utf8");
	assert.match(apply, /data-turnstile-sitekey="0x4AAAAAAG1k_JLoQwfkr6K1"/, "the live widget's site key");
	assert.doesNotMatch(apply, /data-allow-preview|<div data-local-receipt|<details class="preview-tools|<p class="preview-banner/, "no preview fallback, receipt, tools or banners");
	// Text only the local stand-ins, the local preview or the test environment use.
	const markers = ["kicks-local-as", "kicks-local-recovery-until", "XXXX.DUMMY.TOKEN.XXXX", "1x00000000000000000000AA", "시험 로그인", "미리보기 전환", "로컬 시험 전용", "시험 환경 전용", "members-test.kicksuiuc.com", "0x4AAAAAAG0OxJkrJ_vLrfq6"];
	const memberFiles = (f) => /apply-preview|admin\/recruitment|admin\/recovery|ApplicationForm|_form_/.test(f);
	for (const f of files.filter((f) => /\.(html|js|css|xml|json|txt)$/.test(f))) {
		const text = readFileSync(f, "utf8");
		for (const m of markers) assert.equal(text.includes(m), false, `${m} in ${f}`);
		if (!memberFiles(f)) for (const m of ["/api/recruit", "/api/members", "data-application", "turnstile/v0/api.js"]) assert.equal(text.includes(m), false, `${m} outside the members screens: ${f}`);
	}
	assert.equal(existsSync(join(dist, "admin/recovery/index.html")), false, "no web recovery page on the live site");
	const sitemap = readFileSync(join(dist, "sitemap.xml"), "utf8");
	assert.doesNotMatch(sitemap, /apply|admin/);
	const robots = readFileSync(join(dist, "robots.txt"), "utf8");
	assert.match(robots, /^Disallow: \/admin\/$/m);
	assert.match(robots, /^Disallow: \/apply-preview\/$/m);
	assert.match(readFileSync(join(dist, "index.html"), "utf8"), /googletagmanager\.com\/gtag\/js\?id=G-ZKK1G0QSJ8/, "live pages keep analytics");
	const join_ = readFileSync(join(dist, "join/index.html"), "utf8");
	// Step H: /join opens the site's own forms; the Google Forms stay only as a closed backup.
	assert.doesNotMatch(join_, /docs\.google\.com\/forms/, "Join no longer links the Google Forms");
	// The player forms linked are the ones the card says (src/lib/join-status.js); never one it says isn't open.
	// The manager form goes by the managers' own state; the returning managers' link is always there.
	const recruitment = JSON.parse(read("src/data/recruitment.json"));
	const card = playerCard(recruitment);
	const linked = { "new-player": card.button === "new", "returning-player": card.link, "new-manager": managerCard(recruitment).open, "returning-manager": true };
	for (const [f, there] of Object.entries(linked)) assert.equal(join_.includes(`href="/apply-preview/${f}/"`), there, f);
});
test("live Worker bundle: members code only through worker/members.js, no local stand-ins (wrangler deploy --dry-run)", { skip: (!existsSync(dist) && "no dist/ (run npm run build)") || (process.env.RECRUIT_BUNDLE_CHECK === "0" && "RECRUIT_BUNDLE_CHECK=0"), timeout: 240000 }, () => {
	const out = execFileSync("node", ["d1/worker_bundle_check.mjs"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	assert.match(out, /ok {3}no local stand-in files among the inputs/);
	assert.doesNotMatch(out, /FAIL/);
});
// The local main, or origin/main where there is none (a pull request's checkout on CI).
function mainRef() {
	for (const ref of ["main", "origin/main"]) {
		try {
			return execFileSync("git", ["merge-base", "HEAD", ref], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		} catch {
			// try the next one
		}
	}
	return null;
}
const base = mainRef();
// On GitHub Actions the comparison with main must happen: a missing merge base fails there
// instead of skipping (a local run without main still skips).
test("CI compares with main", { skip: process.env.GITHUB_ACTIONS !== "true" && "not on GitHub Actions" }, () => {
	assert.ok(base, "no merge base with main or origin/main (check out with full history)");
});
test("live recruiting, APIs, settings and other systems unchanged since main", { skip: !base && "no git main" }, () => {
	const untouched = [
		"worker", "functions", "wrangler.jsonc", "wrangler.league-test.jsonc",
		"wrangler.members-test.jsonc", "migrations", "migrations-league", "migrations-finance", "migrations-members", ".github",
		"package.json", "package-lock.json", "astro.config.mjs", "src/lib/members", "src/lib/league-writes.js", "src/pages/admin",
		"src/components/Header.astro",
	];
	// B-1 adds one file in functions/ and one in migrations-members/; Admin-1 one in functions/,
	// one page under src/pages/admin/recruitment/ and two actions in authz.js; nothing else there changes.
	// Admin-3 adds one migration and one action in authz.js. Staff operations add one file in
	// functions/, one migration, ops.js and the later-semester guard in writes.js, and one action.
	// Recovery adds one file in functions/, one migration, recovery.js and one dev-only page,
	// and no action in authz.js: no role opens it. Record removal adds one migration. The
	// restore tool adds restore.js under src/lib/members (imported by nothing on the site). The
	// test environment adds test-build.js there (a flag that is false in the live build) and
	// hides the local stand-in switches in the two admin screens in its build.
	const excluded = [...LIVE_CONNECT_FILES, ...JOIN_MEMBER_REMOVED, ...LOGIN_FILES.filter((f) => !f.startsWith("tests/")), ...RECEIPT_FILES.filter((f) => !f.startsWith("tests/")), ...JOIN_MEMBER_FILES.filter((f) => !f.startsWith("tests/")), ...STAFF_BOARD_FILES.filter((f) => !f.startsWith("tests/")), "src/lib/members/restore.js", "src/lib/members/test-build.js", "src/pages/admin/recovery/[...page].astro", ...RECORDS_FILES.filter((f) => !f.startsWith("tests/")), ...STAFF_OPS_FILES.filter((f) => !f.startsWith("tests/")), ...RECOVERY_FILES.filter((f) => !f.startsWith("tests/")), "functions/api/recruit.js", "migrations-members/0002_recruitment.sql", "migrations-members/0003_selection.sql", "migrations-members/0004_intake.sql", "functions/api/recruit-admin.js",
		"src/pages/admin/recruitment/[...page].astro", "src/lib/members/authz.js",
		// The league records entry screen (/admin/) is league work, not recruiting: its look may change.
		"src/pages/admin/index.astro",
		// The league data workflow is league work too; a recruiting branch still may not touch it
		// (it isn't among the approved files below).
		".github/workflows/update-data.yml",
		// Its 5-minute watcher (starts update-data.yml when the approved records are newer) likewise.
		".github/workflows/league-version-watch.yml",
		// The league's write rules are league work: since 2026-12-20 a change the site may show
		// (an ended match) also raises published_version there.
		"src/lib/league-writes.js",
		// The club money page (/admin/finance/) is finance work, not recruiting: its wording may change.
		"src/pages/admin/finance.astro",
		// Club charges (agenda 8-1) are finance work too: their tables in the finance database.
		"migrations-finance/0003_charges.sql",
		// The daily visit counter is the whole site's, not recruiting: what it counts may change.
		"functions/api/visits.js"].map((f) => `:(exclude)${f}`);
	// The pull request check (.github/workflows/ci.yml) may be added; once it is on main,
	// changing or removing it is caught like any other file here.
	// --no-renames: a workflow renamed to ci.yml shows as the old file removed, never as an addition.
	const ciAdded = execFileSync("git", ["diff", "--no-renames", "--name-only", "--diff-filter=A", base, "--", ".github/workflows/ci.yml"], { cwd: root, encoding: "utf8" }).trim();
	// Lines may be added to it (a new check), never removed or changed: no check can be weakened here.
	const ciRemoved = execFileSync("git", ["diff", "--no-renames", "-U0", base, "--", ".github/workflows/ci.yml"], { cwd: root, encoding: "utf8" })
		.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));
	const ciOnlyAdded = ciRemoved.length === 0 ? ".github/workflows/ci.yml" : "";
	// Only the initial addition of these arcade files. Changes to existing files
	// remain checked, and neither path is allowed in a recruiting change below.
	const arcadeAdded = execFileSync("git", ["diff", "--no-renames", "--name-only", "--diff-filter=A", base, "--",
		"functions/api/seven.js", "migrations/0007_seven.sql"], { cwd: root, encoding: "utf8" }).trim().split("\n");
	// Only the Free Kick season boundary is allowed. Any other API edit
	// still fails here, and recruiting changes cannot include this file.
	const freeKick = "functions/api/freekick.js";
	const originalKick = execFileSync("git", ["show", base + ":" + freeKick], { cwd: root, encoding: "utf8" });
	const seasonTwo = originalKick
		.replace("const BEST_PER_NAME", "// Legacy players used bare UUIDs. Keep their scores intact and scope both\n// runs and personal bests to this ladder. Protocol updates need not reset it.\nconst LADDER = 'v2:';\nconst BEST_PER_NAME")
		.replace("FROM freekick_scores)", "FROM freekick_scores WHERE player_id GLOB '${LADDER}*')")
		.replace("? cookie : null", "? LADDER + cookie : null")
		.replace("const playerId = player || crypto.randomUUID();", "const token = player ? cookie : crypto.randomUUID();\n      const playerId = LADDER + token;")
		.replace("kicks-freekick=${playerId}", "kicks-freekick=${token}");
	if (!originalKick.includes("const LADDER") && read(freeKick) === seasonTwo) arcadeAdded.push(freeKick);
	const changed = execFileSync("git", ["diff", "--no-renames", "--name-only", base, "--", ...untouched, ...excluded], { cwd: root, encoding: "utf8" }).trim()
		.split("\n").filter((f) => f && f !== ciAdded && f !== ciOnlyAdded && !arcadeAdded.includes(f)).join("\n");
	assert.equal(changed, "", `changed: ${changed}`);
	const all = execFileSync("git", ["diff", "--name-only", base], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const deleted = execFileSync("git", ["diff", "--name-only", "--diff-filter=D", base], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
	// The approved-files list holds only for a branch that changes the recruiting code itself
	// (its tests alone don't count): other work, such as fixing an unrelated test, is not bound by it.
	const recruitFiles = [...LIVE_CONNECT_FILES, ...APP_FILES, ...B1_FILES, ...B2_FILES, ...B2_REMOVED, ...ADMIN1_FILES, ...ADMIN2_FILES, ...ADMIN3_FILES, ...STAFF_OPS_FILES, ...RECOVERY_FILES, ...RECORDS_FILES, ...RESTORE_FILES, ...TEST_ENV_FILES, ...RECEIPT_FILES, ...LOGIN_FILES, ...JOIN_MEMBER_FILES, ...JOIN_MEMBER_REMOVED, ...STAFF_BOARD_FILES, ...STAFF_TOOLS_FILES];
	// The league's own API and page are on the list for their sign-in, but changing only those is league work.
	// Recognize only this exact routing addition. Any other Worker/config change
	// still activates the complete recruiting file restrictions.
	const original = (file) => execFileSync("git", ["show", base + ":" + file], { cwd: root, encoding: "utf8" });
	const arcadeRouting = ["worker/index.js", "wrangler.jsonc"].filter((file) => {
		const before = original(file);
		const after = file === "worker/index.js"
			? "import { onRequest as seven } from '../functions/api/seven.js';\n" + before.replace(
				"    if (pathname === '/api/keeper')",
				"    if (pathname === '/api/seven') return seven({ request, env });\n    if (pathname === '/api/keeper')")
			: before.replace('"/api/keeper",', '"/api/seven", "/api/keeper",');
		return before !== after && read(file) === after;
	});
	const privacy = "src/pages/privacy.astro";
	const originalNotice = original(privacy);
	const arcadeNotice = originalNotice
		.replace("\"The mini games keep the nickname you type and a random browser ID cookie, to show the leaderboard.\",", "\"Mini games display your nickname and best result publicly and use a random browser ID cookie. 7v7 sends taps for verification after each attempt and keeps detailed results on your device.\",")
		.replace("\"미니 게임은 순위표를 위해 입력한 닉네임과 임의의 브라우저 ID 쿠키를 보관합니다.\",", "\"미니게임은 닉네임과 최고 기록을 공개하고 임의의 브라우저 ID 쿠키를 사용합니다. 7v7은 매 도전 후 검증을 위해 탭 정보를 전송하고 상세 기록은 기기에 저장합니다.\",");
	if (arcadeNotice !== originalNotice && read(privacy) === arcadeNotice) arcadeRouting.push(privacy);
	const leagueOwn = [...arcadeRouting, "functions/api/league.js", "src/pages/admin/index.astro"];
	// The same for club money: its API and page are on the list for their sign-in, but changing only those is finance work.
	const financeOwn = ["functions/api/finance.js", "src/pages/admin/finance.astro"];
	// And for the how-to page for the whole site, on the list for its part on recruiting.
	const everyones = ["docs/site-maintenance.md"];
	const recruitCode = new Set(recruitFiles.filter((f) => !f.startsWith("tests/") && !everyones.includes(f) && !leagueOwn.includes(f) && !financeOwn.includes(f)));
	if (![...all, ...untracked].some((f) => recruitCode.has(f))) return;
	const allowed = new Set([...recruitFiles, "src/layouts/BaseLayout.astro", "AGENTS.md",
		// The same query as in functions/api/league.js, which is on the list: the two change together.
		"d1/public_snapshot.sql", "tests/application-forms.test.mjs", "tests/application-isolation.test.mjs", "tests/application.browser.mjs"]);
	// 내 캐릭터 만들기's own code, part pictures (one file per part) and the layers of a hand-drawn original.
	const character = /^src\/(lib\/character|assets\/character)\/[\w-]+\.(js|ts|json|webp)$/;
	for (const f of [...all, ...untracked]) assert.ok(allowed.has(f) || character.test(f), `outside the approved files: ${f}`);
	assert.deepEqual(deleted.filter((f) => ![...B2_REMOVED, ...JOIN_MEMBER_REMOVED].includes(f)), [], "no other file removed");
});
