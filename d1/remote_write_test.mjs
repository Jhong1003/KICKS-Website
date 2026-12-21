// The league write rules, checked through wrangler's own D1 on this computer.
//
//   node d1/remote_write_test.mjs
//
// Runs the Worker on this computer (wrangler dev --local, wrangler.league-test.jsonc)
// with a throwaway local D1 behind it (.wrangler/test-state), and sends it the
// same cases as tests/league-writes.test.mjs - including two copies of one goal
// sent at the same moment. Local only: d1/local_guard.mjs stops it before it
// runs anything if --remote is passed or the test config points anywhere but
// the local test database. Made-up rows only (league ZZ99-L1, test players and
// account), put back at the end: test rows, their change_log lines and
// published_version. The file name is kept from when this ran on the live D1.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { checkLocalOnly, LOCAL_ARGS, LOCAL_ENV, TEST_DB } from "./local_guard.mjs";

checkLocalOnly();

const PORT = 8799;
const BASE = `http://localhost:${PORT}/api/league/`;
const OWNER = "remote-test-owner@kicks.local";
const L = "ZZ99-L1", M1 = "ZZ99-L1-W01-M01", M2 = "ZZ99-L1-W01-M02";

function sql(command) {
	const out = execFileSync("npx", ["wrangler", "d1", "execute", TEST_DB, ...LOCAL_ARGS, "--json", "--command", command],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: LOCAL_ENV });
	return JSON.parse(out).flatMap((r) => r.results ?? []);
}

const CLEANUP = `
	DELETE FROM change_log WHERE account_id = '${OWNER}';
	DELETE FROM goal_events WHERE match_id IN (SELECT match_id FROM matches WHERE league_id = '${L}');
	DELETE FROM attendance WHERE league_id = '${L}';
	DELETE FROM league_weeks WHERE league_id = '${L}';
	DELETE FROM matches WHERE league_id = '${L}';
	DELETE FROM teams WHERE league_id = '${L}';
	DELETE FROM leagues WHERE league_id = '${L}';
	DELETE FROM seasons WHERE season_id = 'ZZ99';
	DELETE FROM accounts WHERE account_id = '${OWNER}';`;

async function waitForServer(child) {
	for (let i = 0; i < 90; i++) {
		if (child.exitCode !== null) throw new Error("wrangler dev stopped");
		try { const r = await fetch(BASE + "me"); if (r.status) return; } catch { /* not up yet */ }
		await new Promise((r) => setTimeout(r, 1000));
	}
	throw new Error("wrangler dev did not start");
}

const call = async (path, body) => {
	const res = await fetch(BASE + path, body ? {
		method: "POST", body: JSON.stringify(body),
		headers: { Origin: `http://localhost:${PORT}`, "X-Kicks-League": "1", "Content-Type": "application/json" },
	} : {});
	return { status: res.status, data: await res.json() };
};
let n = 0;
const goal = (o = {}) => ({ clientId: `remote-test-${String(++n).padStart(4, "0")}`, matchId: M1, forTeamId: "T1", minute: 3, scorerId: "P001", assistId: "P002", ownGoal: false, ...o });
const week = async () => (await call(`week?league=${L}&week=1`)).data;

const results = [];
async function check(name, fn) {
	try { await fn(); results.push(["ok", name]); console.log(`  ok   ${name}`); }
	catch (e) { results.push(["FAIL", name]); console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// The values to put back. Saved to a file first, so a run stopped half-way
// (Ctrl-C) is put back by the next run instead of keeping its test changes.
const SAVED = "d1/out/local-write-test-before.json";
mkdirSync("d1/out", { recursive: true });
mkdirSync("dist", { recursive: true }); // wrangler dev wants the static folder to exist
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", TEST_DB, ...LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: LOCAL_ENV });
sql(`INSERT OR IGNORE INTO players (player_id, name, status, sort_order) VALUES
	('P001', '테스트 선수 1', 'active', 9901), ('P002', '테스트 선수 2', 'active', 9902), ('P003', '테스트 선수 3', 'active', 9903);`);
const before = existsSync(SAVED)
	? JSON.parse(readFileSync(SAVED, "utf8"))
	: sql("SELECT (SELECT published_version FROM publish_state WHERE id = 1) AS pv, (SELECT COALESCE(MAX(change_id), 0) FROM change_log) AS cl")[0];
writeFileSync(SAVED, JSON.stringify(before));
console.log(`kicks-league before: published_version ${before.pv}, change_log up to #${before.cl}`);
sql(`DELETE FROM change_log WHERE change_id > ${before.cl};` + CLEANUP + `UPDATE publish_state SET published_version = ${before.pv} WHERE id = 1;`); // an interrupted run
const players = sql("SELECT player_id FROM players WHERE player_id IN ('P001', 'P002', 'P003') ORDER BY sort_order").map((r) => r.player_id);
assert.deepEqual(players.length, 3, "needs the three test players");
const [P1, P2, P3] = players;
sql(`
	INSERT INTO seasons VALUES ('ZZ99', 'Remote test', 99);
	INSERT INTO leagues VALUES ('${L}', 'ZZ99', 1, 99);
	INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('${L}', 'T1', 'Test Red', 990), ('${L}', 'T2', 'Test Blue', 991);
	INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES
		('${M1}', '${L}', 1, 'T1', 'T2', 990), ('${M2}', '${L}', 1, 'T2', 'T1', 991);
	INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 1);
	INSERT INTO accounts VALUES ('${OWNER}', 'Remote test', 'owner', datetime('now'), NULL);`);
const snapshotBefore = sql("SELECT json_group_array(client_id) AS s FROM goal_events g JOIN matches m USING (match_id) JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week WHERE w.approved_at IS NOT NULL")[0].s;

const dev = spawn("npx", ["wrangler", "dev", ...LOCAL_ARGS, "--port", String(PORT),
	"--var", `LEAGUE_DEV_EMAIL:${OWNER}`], { stdio: ["ignore", "ignore", "inherit"], env: LOCAL_ENV });
try {
	await waitForServer(dev);
	console.log("Worker running on this computer against the local test D1. Cases:");
	const g1 = goal({ scorerId: P1, assistId: P2 });

	await check("a goal is saved once", async () => {
		assert.equal((await call("goal", g1)).data.status, "saved");
		assert.equal((await week()).draftVersion, 1);
	});
	await check("the same goal resent after a lost response: already_saved, no second bump", async () => {
		assert.equal((await call("goal", g1)).data.status, "already_saved");
		assert.equal((await week()).draftVersion, 1);
	});
	await check("one goal sent from two phones at the same moment is stored once", async () => {
		const g = goal({ scorerId: P1, assistId: null, minute: 5 });
		const [a, b] = await Promise.all([call("goal", g), call("goal", g)]);
		assert.deepEqual([a.data.status, b.data.status].sort(), ["already_saved", "saved"]);
		const w = await week();
		assert.equal(w.goals.filter((x) => x.client_id === g.clientId).length, 1);
		assert.equal(w.draftVersion, 2);
	});
	await check("same clientId, different scorer: conflict, first one kept", async () => {
		const r = await call("goal", { ...g1, scorerId: P3 });
		assert.equal(r.status, 409);
		assert.equal(r.data.status, "conflict");
	});
	await check("void once; voiding again and resending the goal change nothing", async () => {
		assert.equal((await call("goal/void", { clientId: g1.clientId, reason: "test" })).data.status, "voided");
		assert.equal((await call("goal/void", { clientId: g1.clientId })).data.status, "already_voided");
		const re = await call("goal", g1);
		assert.equal(re.data.status, "already_saved");
		assert.equal(re.data.voided, true);
		assert.equal((await week()).draftVersion, 3);
	});
	await check("a goal arriving while the owner reviews makes the approval stale", async () => {
		for (const m of [M1, M2]) await call("match-status", { matchId: m, status: m === M2 ? "cancelled" : "played", from: "scheduled" });
		await call("attendance", { league: L, week: 1, playerId: P1, teamId: "T1", games: 1, from: null });
		await call("attendance", { league: L, week: 1, playerId: P2, teamId: "T1", games: 1, from: null });
		const seen = (await week()).draftVersion;
		await call("goal", goal({ scorerId: P2, assistId: null, minute: 8 }));
		const r = await call("approve", { league: L, week: 1, seenVersion: seen });
		assert.equal(r.status, 409);
		assert.equal(r.data.status, "stale");
	});
	await check("an old attendance request sent late doesn't undo a newer change", async () => {
		const first = { league: L, week: 1, playerId: P3, teamId: "T2", games: 1, from: null };
		assert.equal((await call("attendance", first)).data.status, "saved");
		assert.equal((await call("attendance", { ...first, games: 0, from: { games: 1, teamId: "T2" } })).data.status, "saved");
		const late = await call("attendance", first);
		assert.equal(late.data.status, "changed_elsewhere");
		assert.equal((await week()).attendance.find((a) => a.player_id === P3).games, 0);
	});
	await check("a fix is one write: corrected goal in and old goal voided together, resend changes nothing", async () => {
		const w = await week();
		const old = w.goals.find((x) => !x.voided_at && x.scorer_player_id === P2);
		const fix = { ...goal({ scorerId: P2, assistId: null, minute: 9 }), oldClientId: old.client_id, reason: "test fix" };
		assert.equal((await call("goal/replace", fix)).data.status, "saved");
		assert.equal((await call("goal/replace", fix)).data.status, "already_saved");
		const after = await week();
		assert.ok(after.goals.find((x) => x.client_id === old.client_id).voided_at);
		assert.equal(after.goals.filter((x) => !x.voided_at && x.match_id === M1).length, 2);
		assert.equal(after.draftVersion, w.draftVersion + 1);
	});
	await check("확정 is refused while a goal's scorer isn't marked present", async () => {
		const g = goal({ scorerId: P3, assistId: null, minute: 10 });
		await call("goal", g);
		const r = await call("approve", { league: L, week: 1, seenVersion: (await week()).draftVersion });
		assert.equal(r.data.status, "blocked");
		assert.ok(r.data.problems.some((x) => x.code === "scorer_marked_absent" || x.code === "goal_team_mismatch"));
		await call("goal/void", { clientId: g.clientId, reason: "test" });
	});
	await check("ended matches are in the public data before approval, marked provisional; nothing else of the week", async () => {
		const now = sql("SELECT json_group_array(client_id) AS s FROM goal_events g JOIN matches m USING (match_id) JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week WHERE w.approved_at IS NOT NULL")[0].s;
		assert.equal(now, snapshotBefore, "no week approved yet");
		const pub = await (await fetch(`http://127.0.0.1:${PORT}/api/league/public`)).json();
		const m1 = pub.matches.find((m) => m.match_id === M1), m2 = pub.matches.find((m) => m.match_id === M2);
		assert.deepEqual([m1.home_score, m1.away_score, m1.provisional], [2, 0, 1]);
		assert.deepEqual([m2.home_score, m2.cancelled, m2.provisional], [null, 1, 1]);
		assert.equal(pub.goal_events.filter((g) => g.match_id === M1).length, 2);
		assert.ok(!("open" in pub), "the open week's raw rows are never served");
		assert.ok(pub.published_version > before.pv, "ending a match raised published_version");
	});
	await check("approval at the current version publishes; the cancelled match is not a 0-0", async () => {
		const pv = sql("SELECT published_version AS v FROM publish_state WHERE id = 1")[0].v;
		const r = await call("approve", { league: L, week: 1, seenVersion: (await week()).draftVersion });
		assert.equal(r.data.status, "approved");
		assert.equal(r.data.publishedVersion, pv + 1);
		const w = await week();
		const m1 = w.matches.find((m) => m.match_id === M1), m2 = w.matches.find((m) => m.match_id === M2);
		assert.deepEqual([m1.home_score, m1.away_score], [2, 0]);
		assert.deepEqual([m2.home_score, m2.away_score], [null, null]);
	});
	await check("after approval a new goal is refused, a resend of a saved one is not", async () => {
		assert.equal((await call("goal", goal({ minute: 11 }))).data.status, "week_closed");
		assert.equal((await call("goal", g1)).data.status, "already_saved");
	});
} finally {
	dev.kill("SIGINT");
	sql(`DELETE FROM change_log WHERE change_id > ${before.cl};` + CLEANUP + `
		UPDATE publish_state SET published_version = ${before.pv} WHERE id = 1;`);
	const after = sql("SELECT (SELECT published_version FROM publish_state WHERE id = 1) AS pv, (SELECT COALESCE(MAX(change_id), 0) FROM change_log) AS cl, (SELECT COUNT(*) FROM leagues WHERE league_id = 'ZZ99-L1') AS left_over")[0];
	console.log(`kicks-league after cleanup: published_version ${after.pv}, change_log up to #${after.cl}, test league rows ${after.left_over}`);
	if (after.pv === before.pv && after.left_over === 0) rmSync(SAVED);
}
const failed = results.filter(([s]) => s === "FAIL").length;
console.log(failed ? `\nFAILED: ${failed} of ${results.length}` : `\nOK: all ${results.length} cases pass on the local test D1.`);
process.exit(failed ? 1 : 0);
