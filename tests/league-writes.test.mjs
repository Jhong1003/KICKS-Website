// Write rules for the kicks-league D1 database (src/lib/league-writes.js),
// run against real SQLite with migrations-league applied. D1 runs a batch as
// one transaction, in order, one batch at a time; runBatch below does the
// same, so these cases are what the remote D1 check repeats.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	addGoal, classifyGoal, voidGoal, classifyVoid, replaceGoal, classifyReplace, setAttendance, setMatchStatus,
	approveWeek, classifyApproval,
} from "../src/lib/league-writes.js";
import { publishOpen } from "../functions/api/league.js";

// Every league migration, in order.
const MIGRATIONS = new URL("../migrations-league/", import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(f, MIGRATIONS), "utf8")).join("\n");
const SNAPSHOT = readFileSync(new URL("../d1/public_snapshot.sql", import.meta.url), "utf8");
const L = "SP27-L1";
const M1 = "SP27-L1-W01-M01";
const M2 = "SP27-L1-W01-M02";

function setup() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	db.exec(`
		INSERT INTO seasons VALUES ('SP27', 'Spring 2027', 0);
		INSERT INTO leagues VALUES ('${L}', 'SP27', 1, 0);
		INSERT INTO players (player_id, name, status, sort_order) VALUES
			('P001', 'A', 'active', 0), ('P002', 'B', 'active', 1), ('P003', 'C', 'active', 2);
		INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('${L}', 'T1', 'Red', 0), ('${L}', 'T2', 'Blue', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES
			('${M1}', '${L}', 1, 'T1', 'T2', 0), ('${M2}', '${L}', 1, 'T2', 'T1', 1);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 1);
		INSERT INTO accounts VALUES ('mgr', 'Manager', 'manager', 'x', NULL), ('own', 'Owner', 'owner', 'x', NULL);
	`);
	return db;
}

// One D1 batch: every statement or none.
function runBatch(db, statements) {
	db.exec("BEGIN");
	try {
		for (const [sql, params] of statements) db.prepare(sql).run(...params);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

let n = 0;
const wid = () => `w${++n}`; // a fresh write id for every batch run
const AT = "2027-01-30T16:00:00Z";
const one = (db, sql, ...p) => db.prepare(sql).get(...p);
const count = (db, sql, ...p) => Number(Object.values(one(db, sql, ...p))[0]);
const version = (db) => one(db, "SELECT draft_version FROM league_weeks WHERE league_id = ? AND week = 1", L).draft_version;
const logs = (db) => count(db, "SELECT COUNT(*) FROM change_log");
const goalRow = (db, c) => one(db, "SELECT * FROM goal_events WHERE client_id = ?", c);
// What GET /api/league/public serves: the one SELECT, then publishOpen.
const snapshot = (db) => JSON.stringify(publishOpen(JSON.parse(one(db, SNAPSHOT).snapshot)));
const published = (db) => one(db, "SELECT published_version FROM publish_state").published_version;

function goal(db, over = {}) {
	const g = { clientId: "g1", writeId: wid(), matchId: M1, forTeamId: "T1", minute: 3, scorerId: "P001",
		assistId: "P002", ownGoal: false, by: "mgr", at: AT, ...over };
	runBatch(db, addGoal(g));
	return classifyGoal(goalRow(db, g.clientId), g);
}

function approve(db, seenVersion) {
	const p = { league: L, week: 1, seenVersion, writeId: wid(), by: "own", at: AT };
	runBatch(db, approveWeek(p));
	return classifyApproval(one(db, "SELECT * FROM league_weeks WHERE league_id = ? AND week = 1", L), p);
}

/** What a phone would have seen before changing this attendance row. */
const seen = (db, playerId, week = 1) => {
	const r = one(db, "SELECT games, team_id FROM attendance WHERE league_id = ? AND week = ? AND player_id = ?", L, week, playerId);
	return r ? { games: r.games, teamId: r.team_id } : null;
};

function finishWeek(db) {
	for (const m of [M1, M2]) runBatch(db, setMatchStatus({ matchId: m, status: "played", from: "scheduled", writeId: wid(), by: "mgr", at: AT }));
	markPresent(db, "P002", "T2");
}

function markPresent(db, playerId, teamId, week = 1, games = 6) {
	runBatch(db, setAttendance({ league: L, week, playerId, teamId, games, from: seen(db, playerId, week), writeId: wid(), by: "mgr", at: AT }));
}

test("a goal is saved once: one row, one version bump, one log line", () => {
	const db = setup();
	assert.equal(goal(db).status, "saved");
	assert.equal(version(db), 1);
	assert.equal(logs(db), 1);
});

test("the same goal resent after a lost response changes nothing and reports the earlier save", () => {
	const db = setup();
	goal(db);
	const again = goal(db); // same clientId, new writeId (a new batch run)
	assert.equal(again.status, "already_saved");
	assert.equal(count(db, "SELECT COUNT(*) FROM goal_events"), 1);
	assert.equal(version(db), 1);
	assert.equal(logs(db), 1);
});

test("the same clientId sent from two devices at once is stored once", () => {
	const db = setup();
	// D1 runs one batch at a time, so "at once" means back to back.
	const a = goal(db), b = goal(db);
	assert.deepEqual([a.status, b.status].sort(), ["already_saved", "saved"]);
	assert.equal(count(db, "SELECT COUNT(*) FROM goal_events"), 1);
	assert.equal(version(db), 1);
});

test("the same clientId with different contents is a conflict and keeps the first", () => {
	const db = setup();
	goal(db);
	assert.equal(goal(db, { scorerId: "P003" }).status, "conflict");
	assert.equal(goalRow(db, "g1").scorer_player_id, "P001");
	assert.equal(version(db), 1);
});

test("re-running an already successful batch needs a new writeId", () => {
	const db = setup();
	const g = { clientId: "g1", writeId: wid(), matchId: M1, forTeamId: "T1", scorerId: "P001", by: "mgr", at: AT };
	runBatch(db, addGoal(g));
	runBatch(db, addGoal({ ...g, writeId: wid() }));
	assert.equal(version(db), 1, "a fresh writeId finds no row of its own");
	// Reusing the old writeId would match the old row again: the rule the code depends on.
	runBatch(db, addGoal(g));
	assert.equal(version(db), 2, "documented hazard: never reuse a writeId");
});

test("a void happens once; voiding again or resending the goal changes nothing", () => {
	const db = setup();
	goal(db);
	const v = { clientId: "g1", writeId: wid(), reason: "wrong scorer", by: "mgr", at: AT };
	runBatch(db, voidGoal(v));
	assert.equal(classifyVoid(goalRow(db, "g1"), v).status, "voided");
	assert.equal(version(db), 2);
	const v2 = { ...v, writeId: wid() };
	runBatch(db, voidGoal(v2));
	assert.equal(classifyVoid(goalRow(db, "g1"), v2).status, "already_voided");
	const resent = goal(db);
	assert.equal(resent.status, "already_saved");
	assert.equal(resent.voided, true, "the resend reports the goal as voided");
	assert.equal(count(db, "SELECT COUNT(*) FROM goal_events WHERE voided_at IS NULL"), 0);
	assert.equal(version(db), 2);
	assert.equal(logs(db), 2);
});

test("voiding a goal the server has not received yet is not_found and changes nothing", () => {
	const db = setup();
	const v = { clientId: "never-sent", writeId: wid(), by: "mgr", at: AT };
	runBatch(db, voidGoal(v));
	assert.equal(classifyVoid(goalRow(db, "never-sent"), v).status, "not_found");
	assert.equal(version(db), 0);
	assert.equal(logs(db), 0);
});

test("approval at the version the owner saw closes the week and publishes", () => {
	const db = setup();
	goal(db);
	finishWeek(db);
	const before = one(db, "SELECT published_version FROM publish_state").published_version;
	assert.equal(approve(db, version(db)).status, "approved");
	assert.equal(one(db, "SELECT published_version FROM publish_state").published_version, before + 1);
	assert.deepEqual({ ...one(db, `SELECT home_score, away_score FROM matches WHERE match_id = '${M1}'`) }, { home_score: 1, away_score: 0 });
	assert.deepEqual({ ...one(db, `SELECT home_score, away_score FROM matches WHERE match_id = '${M2}'`) }, { home_score: 0, away_score: 0 });
});

test("a goal saved while the owner reviews version 12 makes that approval stale (409)", () => {
	const db = setup();
	finishWeek(db);
	const seen = version(db);
	goal(db); // arrives between "owner looked" and "owner pressed approve"
	const result = approve(db, seen);
	assert.equal(result.status, "stale");
	assert.equal(result.draftVersion, seen + 1);
	assert.equal(one(db, "SELECT approved_at FROM league_weeks").approved_at, null);
	const shown = published(db);
	assert.equal(approve(db, seen).status, "stale");
	assert.equal(published(db), shown, "a refused approval raises nothing");
	assert.equal(approve(db, version(db)).status, "approved", "approving the new summary works");
});

test("after approval a new goal is refused, and a resend of a saved goal still reports the save", () => {
	const db = setup();
	goal(db);
	finishWeek(db);
	approve(db, version(db));
	const late = goal(db, { clientId: "g-late", minute: 11 });
	assert.equal(late.status, "week_closed");
	assert.equal(goalRow(db, "g-late"), undefined);
	assert.equal(goal(db).status, "already_saved");
	const v = { clientId: "g1", writeId: wid(), by: "mgr", at: AT };
	runBatch(db, voidGoal(v));
	assert.equal(classifyVoid(goalRow(db, "g1"), v).status, "week_closed");
	const r = { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null, writeId: wid(), by: "mgr", at: AT };
	runBatch(db, setAttendance(r));
	assert.equal(count(db, "SELECT COUNT(*) FROM attendance WHERE player_id = 'P001'"), 0, "attendance is closed too");
});

test("approval is blocked by an unknown scorer or a match not yet played or cancelled", () => {
	const db = setup();
	goal(db, { scorerId: null, assistId: null });
	finishWeek(db);
	assert.equal(approve(db, version(db)).status, "blocked");
	const db2 = setup();
	runBatch(db2, setMatchStatus({ matchId: M1, status: "played", from: "scheduled", writeId: wid(), by: "mgr", at: AT }));
	assert.equal(approve(db2, version(db2)).status, "blocked", "M2 is still scheduled");
	runBatch(db2, setMatchStatus({ matchId: M2, status: "cancelled", from: "scheduled", writeId: wid(), by: "mgr", at: AT }));
	assert.equal(approve(db2, version(db2)).status, "blocked", "no attendance entered yet");
	markPresent(db2, "P001", "T1");
	assert.equal(approve(db2, version(db2)).status, "approved");
	assert.deepEqual({ ...one(db2, `SELECT home_score, away_score FROM matches WHERE match_id = '${M2}'`) },
		{ home_score: null, away_score: null }, "a cancelled match is never a 0-0");
});

test("approval waits until everyone from last week is marked present or absent this week", () => {
	const db = setup();
	finishWeek(db);
	assert.equal(approve(db, version(db)).status, "approved", "week 1 has no earlier week to compare with");
	db.exec(`INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, status, sort_order) VALUES ('${L}-W02-M01', '${L}', 2, 'T1', 'T2', 'played', 9);
		INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('${L}', 1, 'P003', 'T1', 6, 5);`);
	const approve2 = () => {
		const p = { league: L, week: 2, seenVersion: one(db, "SELECT draft_version FROM league_weeks WHERE week = 2").draft_version, writeId: wid(), by: "own", at: AT };
		runBatch(db, approveWeek(p));
		return classifyApproval(one(db, "SELECT * FROM league_weeks WHERE league_id = ? AND week = 2", L), p);
	};
	markPresent(db, "P002", "T2", 2, 1);
	assert.equal(approve2().status, "blocked", "P003 played week 1 and isn't marked for week 2");
	markPresent(db, "P003", "T1", 2, 0);
	assert.equal(approve2().status, "approved", "absent counts as marked");
});

test("week 1: 확정 waits for everyone on the league's drawn roster", () => {
	const db = setup();
	db.exec(`INSERT INTO league_rosters (league_id, player_id, team_id, sort_order) VALUES
		('${L}', 'P002', 'T2', 0), ('${L}', 'P003', 'T1', 1);`);
	finishWeek(db); // marks P002 present
	assert.equal(approve(db, version(db)).status, "blocked", "P003 is on the roster and not marked");
	markPresent(db, "P003", "T1", 1, 0);
	assert.equal(approve(db, version(db)).status, "approved");
});

test("approving twice publishes once", () => {
	const db = setup();
	finishWeek(db);
	const v = version(db), before = published(db);
	assert.equal(approve(db, v).status, "approved");
	assert.equal(approve(db, v).status, "already_approved");
	assert.equal(published(db), before + 1);
	assert.equal(count(db, "SELECT COUNT(*) FROM change_log WHERE table_name = 'league_weeks'"), 1);
});

test("attendance: a change bumps the version and logs before/after; the same value again does nothing", () => {
	const db = setup();
	const set = (games) => runBatch(db, setAttendance({ league: L, week: 1, playerId: "P001", teamId: "T1", games, from: seen(db, "P001"), writeId: wid(), by: "mgr", at: AT }));
	set(6);
	assert.equal(version(db), 1);
	set(6);
	assert.equal(version(db), 1);
	set(3);
	assert.equal(version(db), 2);
	assert.equal(logs(db), 2);
	const last = one(db, "SELECT before_json, after_json FROM change_log ORDER BY change_id DESC LIMIT 1");
	assert.deepEqual(JSON.parse(last.before_json), { team_id: "T1", games: 6 });
	assert.deepEqual(JSON.parse(last.after_json), { team_id: "T1", games: 3 });
});

test("a fix is one change: new goal in, old voided, one version bump, two log lines", () => {
	const db = setup();
	goal(db);
	const r = { clientId: "g2", writeId: wid(), matchId: M1, forTeamId: "T1", minute: 4, scorerId: "P001", assistId: null,
		ownGoal: false, by: "mgr", at: AT, oldClientId: "g1", reason: "고침" };
	runBatch(db, replaceGoal(r));
	assert.equal(classifyReplace(goalRow(db, "g2"), goalRow(db, "g1"), r).status, "saved");
	assert.equal(goalRow(db, "g1").void_reason, "고침");
	assert.equal(version(db), 2);
	assert.equal(logs(db), 3);
	const again = { ...r, writeId: wid() };
	runBatch(db, replaceGoal(again));
	assert.equal(classifyReplace(goalRow(db, "g2"), goalRow(db, "g1"), again).status, "already_saved");
	assert.equal(version(db), 2, "a resend changes nothing");
	assert.equal(logs(db), 3);
	const other = { ...r, clientId: "g3", writeId: wid(), matchId: M2, forTeamId: "T1", oldClientId: "g2" };
	runBatch(db, replaceGoal(other));
	assert.equal(goalRow(db, "g3"), undefined, "a fix can't move a goal to another match");
	assert.equal(goalRow(db, "g2").voided_at, null);
});

test("a batch that fails part-way leaves no goal, no version bump and no log", () => {
	const db = setup();
	const statements = addGoal({ clientId: "g1", writeId: wid(), matchId: M1, forTeamId: "T1", scorerId: "P001", by: "mgr", at: AT });
	statements.push(["INSERT INTO goal_events (client_id, match_id, sort_order) VALUES ('x', 'no-such-match', 0)", []]);
	assert.throws(() => runBatch(db, statements));
	assert.equal(count(db, "SELECT COUNT(*) FROM goal_events"), 0);
	assert.equal(version(db), 0);
	assert.equal(logs(db), 0);
});

const shownMatch = (db, id) => JSON.parse(snapshot(db)).matches.find((m) => m.match_id === id);
const end = (db, m, status = "played", from = "scheduled") => runBatch(db, setMatchStatus({ matchId: m, status, from, writeId: wid(), by: "mgr", at: AT }));

test("goals of a match still being played change nothing on the site, nor published_version", () => {
	const db = setup();
	const before = snapshot(db);
	markPresent(db, "P001", "T1");
	markPresent(db, "P002", "T1");
	goal(db);
	goal(db, { clientId: "g2", scorerId: null, assistId: null, minute: 5 });
	assert.equal(snapshot(db), before, "nothing has ended");
	assert.equal(published(db), 0);
	assert.ok(!snapshot(db).includes('"open"') && !snapshot(db).includes("g2"), "the open week's raw rows are never served");
});

test("a match is on the site once it has ended, before 확정, marked provisional", () => {
	const db = setup();
	markPresent(db, "P001", "T1");
	markPresent(db, "P002", "T1");
	markPresent(db, "P003", "T2");
	goal(db);
	goal(db, { clientId: "g2", forTeamId: "T2", scorerId: "P003", assistId: null, minute: 7 });
	end(db, M1);
	assert.equal(published(db), 1, "ending it raises published_version: the watcher starts an update");
	const after = JSON.parse(snapshot(db));
	assert.deepEqual(["home_score", "away_score", "cancelled", "provisional"].map((k) => shownMatch(db, M1)[k]), [1, 1, 0, 1]);
	assert.equal(shownMatch(db, M2).home_score, null, "the other match is still to be played");
	assert.equal(after.goal_events.length, 2);
	assert.deepEqual(after.attendance.map((a) => [a.player_id, a.games]).sort(), [["P001", 6], ["P002", 6], ["P003", 6]]);
	// A goal fixed after the end moves the site: the version goes up again.
	runBatch(db, replaceGoal({ clientId: "g3", writeId: wid(), matchId: M1, forTeamId: "T1", minute: 8, scorerId: "P001", assistId: null,
		ownGoal: false, by: "mgr", at: AT, oldClientId: "g2", reason: "고침" }));
	assert.equal(published(db), 2);
	assert.deepEqual([shownMatch(db, M1).home_score, shownMatch(db, M1).away_score], [2, 0]);
	// 확정: the same result, no longer provisional.
	end(db, M2);
	assert.equal(approve(db, version(db)).status, "approved");
	assert.deepEqual([shownMatch(db, M1).home_score, shownMatch(db, M1).away_score, shownMatch(db, M1).provisional], [2, 0, undefined]);
	assert.equal(JSON.parse(snapshot(db)).goal_events.length, 2);
});

test("an ended match with something 확정 would refuse stays off until it is fixed", () => {
	const db = setup();
	markPresent(db, "P001", "T1");
	goal(db, { scorerId: null, assistId: null });
	end(db, M1);
	end(db, M2);
	assert.equal(shownMatch(db, M1).home_score, null, "unknown scorer");
	assert.deepEqual([shownMatch(db, M2).home_score, shownMatch(db, M2).away_score, shownMatch(db, M2).provisional], [0, 0, 1], "the clean one shows");
	assert.equal(JSON.parse(snapshot(db)).goal_events.length, 0);
	const v = published(db);
	runBatch(db, replaceGoal({ clientId: "g2", writeId: wid(), matchId: M1, forTeamId: "T1", minute: 3, scorerId: "P002", assistId: null,
		ownGoal: false, by: "mgr", at: AT, oldClientId: "g1", reason: "득점자" }));
	assert.equal(published(db), v + 1);
	assert.equal(shownMatch(db, M1).home_score, null, "scorer not marked present yet");
	markPresent(db, "P002", "T2");
	assert.equal(shownMatch(db, M1).home_score, null, "marked for the other team: the goal is on the wrong side");
	markPresent(db, "P002", "T1");
	assert.equal(published(db), v + 3, "attendance changes in a week with an ended match raise it too");
	assert.deepEqual([shownMatch(db, M1).home_score, shownMatch(db, M1).away_score], [1, 0]);
	// A cancelled match shows as cancelled only with no live goal in it.
	end(db, M2, "cancelled", "played");
	assert.equal(shownMatch(db, M2).cancelled, 1);
	const u = published(db);
	const voiding = { clientId: "g2", writeId: wid(), reason: "x", by: "mgr", at: AT };
	runBatch(db, voidGoal(voiding));
	assert.equal(published(db), u + 1, "a goal voided in an ended match raises it once");
	runBatch(db, voidGoal({ ...voiding, writeId: wid() }));
	assert.equal(published(db), u + 1, "voiding it again raises nothing");
	assert.deepEqual([shownMatch(db, M1).home_score, shownMatch(db, M1).away_score], [0, 0]);
	// Back to 경기 전 (리셋): off the site again, and the version goes up so the site follows.
	const w = published(db);
	end(db, M1, "scheduled", "played");
	assert.equal(published(db), w + 1);
	assert.equal(shownMatch(db, M1).home_score, null);
	assert.equal(shownMatch(db, M1).provisional, undefined);
});

test("one week's shown matches have every goal timed or none, as the data update requires", () => {
	const db = setup();
	markPresent(db, "P001", "T1");
	goal(db, { assistId: null });
	goal(db, { clientId: "g2", matchId: M2, minute: null, assistId: null });
	end(db, M1);
	end(db, M2);
	assert.equal(shownMatch(db, M1).home_score, 1);
	assert.equal(shownMatch(db, M2).home_score, null, "an untimed goal beside a timed one waits");
});

test("week 1: a marked player's real row takes the place of the drawn roster's", () => {
	const db = setup();
	db.exec(`UPDATE players SET status = 'new' WHERE player_id = 'P003';
		INSERT INTO league_rosters (league_id, player_id, team_id, sort_order) VALUES
		('${L}', 'P001', 'T1', 0), ('${L}', 'P002', 'T1', 1), ('${L}', 'P003', 'T2', 2)`);
	assert.deepEqual(JSON.parse(snapshot(db)).attendance.map((a) => [a.player_id, a.games]), [["P001", 0], ["P002", 0], ["P003", 0]]);
	markPresent(db, "P001", "T1");
	markPresent(db, "P003", "T2");
	end(db, M1);
	const after = JSON.parse(snapshot(db));
	assert.deepEqual(after.attendance.map((a) => [a.player_id, a.games]).sort(), [["P001", 6], ["P002", 0], ["P003", 6]], "P002 isn't marked yet: the drawn row stays");
	assert.equal(after.players.find((p) => p.player_id === "P003").status, "active", "a new player marked in a shown week has played");
});

test("a week where someone is marked for another team, with no such move in transfers.json, waits whole", () => {
	const db = setup();
	db.exec(`INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES ('SP27-L1-W02-M01', '${L}', 2, 'T1', 'T2', 2);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);`);
	markPresent(db, "P001", "T1");
	markPresent(db, "P002", "T2");
	end(db, M1);
	end(db, M2);
	assert.equal(approve(db, version(db)).status, "approved");
	markPresent(db, "P001", "T1", 2);
	markPresent(db, "P002", "T1", 2); // T2 in week 1: a slip of the finger, or a move nobody listed
	end(db, "SP27-L1-W02-M01");
	const w2 = () => JSON.parse(snapshot(db)).matches.find((m) => m.match_id === "SP27-L1-W02-M01");
	assert.equal(w2().home_score, null, "held back: the data update would refuse the move");
	assert.equal(JSON.parse(snapshot(db)).attendance.filter((a) => a.week === 2).length, 0);
	markPresent(db, "P002", "T2", 2);
	assert.deepEqual([w2().home_score, w2().provisional], [0, 1], "fixed: shown");
});

test("an open week that would contradict a later confirmed week waits too", () => {
	const db = setup();
	const W2 = "SP27-L1-W02-M01";
	db.exec(`INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES ('${W2}', '${L}', 2, 'T1', 'T2', 2);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);`);
	markPresent(db, "P001", "T1", 2);
	markPresent(db, "P002", "T2", 2);
	end(db, W2);
	const v2 = one(db, "SELECT draft_version FROM league_weeks WHERE league_id = ? AND week = 2", L).draft_version;
	runBatch(db, approveWeek({ league: L, week: 2, seenVersion: v2, writeId: wid(), by: "own", at: AT }));
	assert.ok(one(db, "SELECT approved_at FROM league_weeks WHERE league_id = ? AND week = 2", L).approved_at, "week 2 confirmed first");
	markPresent(db, "P001", "T1");
	markPresent(db, "P002", "T1"); // T2 in the confirmed week 2
	end(db, M1);
	assert.equal(shownMatch(db, M1).home_score, null);
	markPresent(db, "P002", "T2");
	assert.deepEqual([shownMatch(db, M1).home_score, shownMatch(db, M1).provisional], [0, 1]);
});

