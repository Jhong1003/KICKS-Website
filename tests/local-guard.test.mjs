// d1/local_guard.mjs: the d1/ test scripts run only against the local test D1.
// Run: node --test tests/local-guard.test.mjs  (reads the two configs; sends nothing)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { localOnlyProblems, parseJsonc, TEST_DB, MEMBERS_TARGET, PLACEHOLDER_ID } from "../d1/local_guard.mjs";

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

test("JSONC: comments go, // inside strings stays", () => {
	assert.deepEqual(parseJsonc('{\n // note\n "a": "https://x.test", /* b */ "c": [1,],\n}'), { a: "https://x.test", c: [1] });
});
