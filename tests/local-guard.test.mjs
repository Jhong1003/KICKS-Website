// d1/local_guard.mjs: the d1/ test scripts run only against the local test D1.
// Run: node --test tests/local-guard.test.mjs  (reads the two configs; sends nothing)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { localOnlyProblems, parseJsonc, TEST_DB } from "../d1/local_guard.mjs";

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

test("JSONC: comments go, // inside strings stays", () => {
	assert.deepEqual(parseJsonc('{\n // note\n "a": "https://x.test", /* b */ "c": [1,],\n}'), { a: "https://x.test", c: [1] });
});
