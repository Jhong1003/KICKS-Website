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
const snapshot = (db) => one(db, SNAPSHOT).snapshot;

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
	assert.equal(one(db, "SELECT published_version FROM publish_state").published_version, 0);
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
	const v = version(db);
	assert.equal(approve(db, v).status, "approved");
	assert.equal(approve(db, v).status, "already_approved");
	assert.equal(one(db, "SELECT published_version FROM publish_state").published_version, 1);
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

test("draft goals don't change the public snapshot or published_version until approval", () => {
	const db = setup();
	const published = snapshot(db);
	goal(db);
	goal(db, { clientId: "g2", forTeamId: "T2", scorerId: "P003", assistId: null, minute: 7 });
	finishWeek(db);
	runBatch(db, setAttendance({ league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: seen(db, "P001"), writeId: wid(), by: "mgr", at: AT }));
	assert.equal(snapshot(db), published, "drafts stay out");
	approve(db, version(db));
	const after = JSON.parse(snapshot(db));
	assert.equal(after.published_version, 1);
	assert.equal(after.goal_events.length, 2);
	assert.equal(after.attendance.length, 2);
	assert.equal(after.matches.find((m) => m.match_id === M1).home_score, 1);
});
