// d1/local_guard.mjs: the d1/ test scripts run only against the local test D1.
// Run: node --test tests/local-guard.test.mjs  (reads the two configs; sends nothing)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { localOnlyProblems, parseJsonc, TEST_DB, MEMBERS_TARGET, RECRUIT_TARGET, PLACEHOLDER_ID, PERSIST, recruitDevArgs, RECRUIT_LOCAL_ARGS, recruitEnv, RECRUIT_ENV, RECRUIT_ENV_ALLOW } from "../d1/local_guard.mjs";

const live = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
const testCfg = parseJsonc(readFileSync("wrangler.league-test.jsonc", "utf8"));
const liveDb = live.d1_databases.find((d) => d.binding === "LEAGUE_DB");
const withDb = (o) => ({ ...testCfg, d1_databases: [{ ...testCfg.d1_databases[0], ...o }] });

test("the committed test config is local only", () => {
	assert.deepEqual(localOnlyProblems([], testCfg, live), []);
	assert.equal(testCfg.d1_databases[0].database_name, TEST_DB);
});

test("the live site config is served on its custom domains only", () => {
	assert.equal(live.workers_dev, false);
	assert.equal(live.preview_urls, false);
});

test("refused: --remote, remote: true, a live id or name, other bindings", () => {
	assert.ok(localOnlyProblems(["--remote"], testCfg, live).length);
	assert.ok(localOnlyProblems(["--remote=true"], testCfg, live).length);
	assert.ok(localOnlyProblems([], withDb({ remote: true }), live).length);
	assert.ok(localOnlyProblems([], withDb({ database_id: liveDb.database_id }), live).length);
	assert.ok(localOnlyProblems([], withDb({ database_name: liveDb.database_name }), live).length);
	assert.ok(localOnlyProblems([], { ...testCfg, r2_buckets: [{ binding: "RECEIPTS", bucket_name: "x" }] }, live).length);
	assert.ok(localOnlyProblems([], { ...testCfg, ai: { binding: "AI" } }, live).length);
	assert.ok(localOnlyProblems([], { ...testCfg, vars: { X: "1" } }, live).length);
	assert.ok(localOnlyProblems([], { ...testCfg, d1_databases: [...testCfg.d1_databases, liveDb] }, live).length);
});

test("members test config is local only, and never the live members database", () => {
	const membersCfg = parseJsonc(readFileSync(MEMBERS_TARGET.config, "utf8"));
	assert.deepEqual(localOnlyProblems([], membersCfg, live, MEMBERS_TARGET), []);
	assert.equal(membersCfg.d1_databases[0].database_id, PLACEHOLDER_ID);
	assert.equal(membersCfg.main, undefined);
	const withMembersDb = (o) => ({ ...membersCfg, d1_databases: [{ ...membersCfg.d1_databases[0], ...o }] });
	assert.ok(localOnlyProblems(["--remote"], membersCfg, live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], withMembersDb({ remote: true }), live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], withMembersDb({ database_id: liveDb.database_id }), live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], withMembersDb({ database_id: "11111111-1111-4111-8111-111111111111" }), live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], withMembersDb({ binding: "LEAGUE_DB" }), live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], { ...membersCfg, r2_buckets: [{ binding: "RECEIPTS", bucket_name: "x" }] }, live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], { ...membersCfg, ai: { binding: "AI" } }, live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], { ...membersCfg, vars: { X: "1" } }, live, MEMBERS_TARGET).length);
	// The live members database (launch step E) is refused like any live one, by id and by name.
	const liveMembers = live.d1_databases.find((d) => d.binding === "MEMBERS_DB");
	assert.equal(liveMembers.database_name, "kicks-members");
	assert.ok(localOnlyProblems([], withMembersDb({ database_id: liveMembers.database_id }), live, MEMBERS_TARGET).length);
	assert.ok(localOnlyProblems([], withMembersDb({ database_name: liveMembers.database_name }), live, MEMBERS_TARGET).length);
	const recruitCfg = parseJsonc(readFileSync(RECRUIT_TARGET.config, "utf8"));
	const withRecruitDb = (o) => ({ ...recruitCfg, d1_databases: [{ ...recruitCfg.d1_databases[0], ...o }] });
	assert.ok(localOnlyProblems([], withRecruitDb({ database_id: liveMembers.database_id }), live, RECRUIT_TARGET).length);
	assert.ok(localOnlyProblems([], withRecruitDb({ database_name: liveMembers.database_name }), live, RECRUIT_TARGET).length);
});

test("recruitment test config: local, 127.0.0.1 only, its own Worker and state, only allowed variables, never in the live config", () => {
	const cfg = parseJsonc(readFileSync(RECRUIT_TARGET.config, "utf8"));
	assert.deepEqual(localOnlyProblems([], cfg, live, RECRUIT_TARGET), []);
	assert.equal(cfg.main, "d1/recruit_local_worker.mjs");
	assert.equal(cfg.d1_databases[0].database_id, PLACEHOLDER_ID);
	assert.notEqual(RECRUIT_TARGET.persist, PERSIST, "its own local state folder");
	const withDb = (o) => ({ ...cfg, d1_databases: [{ ...cfg.d1_databases[0], ...o }] });
	const refused = (argv, c = cfg) => assert.ok(localOnlyProblems(argv, c, live, RECRUIT_TARGET).length, JSON.stringify(argv) + JSON.stringify(c).slice(0, 60));
	for (const argv of [["--remote"], ["--ip", "0.0.0.0"], ["--ip=0.0.0.0"], ["--host", "example.com"], ["--local-upstream", "x"], ["--routes", "x"], ["tunnel"], ["--x-tunnel"]]) refused(argv);
	refused([], withDb({ remote: true }));
	refused([], withDb({ database_id: liveDb.database_id }));
	refused([], withDb({ binding: "LEAGUE_DB" }));
	refused([], { ...cfg, main: "worker/index.js" });
	refused([], { ...cfg, assets: { directory: "./dist" } });
	refused([], { ...cfg, r2_buckets: [{ binding: "RECEIPTS", bucket_name: "x" }] });
	refused([], { ...cfg, ai: { binding: "AI" } });
	refused([], { ...cfg, vars: { TURNSTILE_SECRET: "x" } });
	refused([], { ...cfg, d1_databases: [...cfg.d1_databases, liveDb] });
	const dev = recruitDevArgs(8798);
	assert.deepEqual(dev.slice(dev.indexOf("--ip"), dev.indexOf("--ip") + 2), ["--ip", "127.0.0.1"]);
	assert.ok(dev.includes("--local") && RECRUIT_LOCAL_ARGS.includes(RECRUIT_TARGET.persist));
	// Made-up values with the names of real sign-ins: none may reach a child process.
	const fake = {
		PATH: process.env.PATH, HOME: "/home/made-up", LANG: "C.UTF-8",
		GH_TOKEN: "made-up-1", GITHUB_TOKEN: "made-up-2", AWS_ACCESS_KEY_ID: "made-up-3", AWS_SECRET_ACCESS_KEY: "made-up-4",
		CLOUDSDK_AUTH_ACCESS_TOKEN: "made-up-5", SESSION_MESSAGING_TOKEN: "made-up-6", CLOUDFLARE_API_TOKEN: "made-up-7",
		CLOUDFLARE_ACCOUNT_ID: "made-up-8", WRANGLER_AUTH_TOKEN: "made-up-9", HTTPS_PROXY: "http://made-up:1", NPM_CONFIG_USERCONFIG: "/made-up",
	};
	const env = recruitEnv(fake);
	assert.deepEqual(Object.keys(env).sort(), ["CLOUDFLARE_CF_FETCH_ENABLED", "HOME", "LANG", "PATH", "WRANGLER_SEND_METRICS"]);
	const seen = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { encoding: "utf8", env }));
	assert.ok(!Object.values(seen).some((v) => String(v).startsWith("made-up") || String(v).includes("http://made-up")), "no made-up sign-in in the child");
	// macOS adds __CF_USER_TEXT_ENCODING to every process it starts (a text-encoding hint, not a sign-in).
	const osAdded = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
	assert.deepEqual(Object.keys(seen).filter((k) => !RECRUIT_ENV_ALLOW.includes(k) && !["WRANGLER_SEND_METRICS", "CLOUDFLARE_CF_FETCH_ENABLED", ...osAdded].includes(k)), []);
	assert.deepEqual(RECRUIT_ENV_ALLOW, ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"], "named one by one, no prefixes");
	assert.ok(Object.isFrozen(RECRUIT_ENV));
	assert.ok(Object.keys(RECRUIT_ENV).every((k) => RECRUIT_ENV_ALLOW.includes(k) || ["WRANGLER_SEND_METRICS", "CLOUDFLARE_CF_FETCH_ENABLED"].includes(k)));
	assert.doesNotMatch(readFileSync("d1/recruit_concurrency_test.mjs", "utf8") + readFileSync("d1/worker_bundle_check.mjs", "utf8"), /["']npx["']/, "never npx");
	const localWorker = readFileSync("d1/recruit_local_worker.mjs", "utf8");
	assert.match(localWorker, /^const PAGES = "http:\/\/127\.0\.0\.1:4321";$/m, "pages come from this computer's astro dev only");
	assert.deepEqual([...localWorker.matchAll(/(?<!async )\bfetch\(([^,]+),/g)].map((m) => m[1]), ["`${PAGES}${url.pathname}${url.search}`"], "its only outgoing request");
	assert.match(readFileSync("d1/recruit_dev.mjs", "utf8"), /checkLocalOnly\(process\.argv\.slice\(2\), RECRUIT_TARGET\);/);
	// Recruitment Admin-1: the stand-in sign-in lives only here, after the loopback check,
	// and names only made-up example.test people; the made-up people are seeded locally only.
	const loopback = localWorker.indexOf('if (!LOOPBACK.has(url.hostname)) return new Response("local test only", { status: 403 });');
	const adminRoute = localWorker.indexOf('handleRecruitAdmin(request, env, { signedInEmail: localSignIn');
	assert.ok(loopback > 0 && adminRoute > loopback, "admin route only after the loopback check");
	assert.match(localWorker, /return code === "NONE" \? null : `\$\{code\.toLowerCase\(\)\}@example\.test`;/);
	assert.match(readFileSync("d1/recruit_dev.mjs", "utf8"), /email: `\$\{code\.toLowerCase\(\)\}@example\.test`/);
	// Admin-2: the made-up track leads go into the local test database only, through the same seed.
	assert.match(readFileSync("d1/recruit_dev.mjs", "utf8"), /INSERT INTO selection_leads \(member_id, season, track, assigned_at, assigned_by\) VALUES \(\?1, \?2, \?3, \?4, 'setup'\)/);
	// The live Worker routes recruiting only through worker/members.js, which has none of the local stand-ins.
	assert.doesNotMatch(readFileSync("worker/members.js", "utf8"), /recruit_local_worker|localSignIn|example\.test|kicks-local/);
});

test("JSONC: comments go, // inside strings stays", () => {
	assert.deepEqual(parseJsonc('{\n // note\n "a": "https://x.test", /* b */ "c": [1,],\n}'), { a: "https://x.test", c: [1] });
});
