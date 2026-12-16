// d1/local_guard.mjs: the d1/ test scripts run only against the local test D1.
// Run: node --test tests/local-guard.test.mjs  (reads the two configs; sends nothing)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { localOnlyProblems, parseJsonc, TEST_DB, MEMBERS_TARGET, RECRUIT_TARGET, PLACEHOLDER_ID, PERSIST, recruitDevArgs, RECRUIT_LOCAL_ARGS } from "../d1/local_guard.mjs";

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

test("members test config is local only, and the live config has no members database", () => {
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
	const liveText = readFileSync("wrangler.jsonc", "utf8");
	assert.ok(!/MEMBERS_DB|migrations-members|kicks-members/.test(liveText));
});

test("recruitment test config: local, 127.0.0.1 only, its own Worker and state, never in the live config", async () => {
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
	process.env.CLOUDFLARE_API_TOKEN = "made-up-token";
	process.env.CLOUDFLARE_ACCOUNT_ID = "made-up-account";
	const fresh = await import("../d1/local_guard.mjs?with-made-up-credentials");
	assert.equal(fresh.RECRUIT_ENV.CLOUDFLARE_API_TOKEN, undefined);
	assert.equal(fresh.RECRUIT_ENV.CLOUDFLARE_ACCOUNT_ID, undefined);
	assert.equal(fresh.RECRUIT_ENV.WRANGLER_SEND_METRICS, "false");
	delete process.env.CLOUDFLARE_API_TOKEN;
	delete process.env.CLOUDFLARE_ACCOUNT_ID;
	assert.ok(!/recruit/.test(readFileSync("wrangler.jsonc", "utf8")));
	assert.ok(!/recruit/.test(readFileSync("worker/index.js", "utf8")), "the live Worker has no /api/recruit route");
});

test("JSONC: comments go, // inside strings stays", () => {
	assert.deepEqual(parseJsonc('{\n // note\n "a": "https://x.test", /* b */ "c": [1,],\n}'), { a: "https://x.test", c: [1] });
});
