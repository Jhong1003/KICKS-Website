// Fixing a confirmed week and a player's name (src/lib/league-corrections.js) through the
// real Worker entry, against SQLite with migrations-league applied. Made-up people only.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { weekProblems } from "../functions/api/league.js";
import { cleanName } from "../src/lib/league-corrections.js";

const MIGRATIONS = new URL("../migrations-league/", import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(new URL(f, MIGRATIONS), "utf8")).join("\n");
const SNAPSHOT = readFileSync(new URL("../d1/public_snapshot.sql", import.meta.url), "utf8");
const L = "SP27-L1", M1 = `${L}-W01-M01`, M2 = `${L}-W01-M02`, M3 = `${L}-W02-M01`;
const LOCAL = "http://localhost:8787";

/** Week 1 confirmed (M1 1:1, M2 0:0), week 2 confirmed, week 3 open. */
function setup() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	raw.exec(SCHEMA);
	raw.exec(`
		INSERT INTO seasons VALUES ('SP27', 'Spring 2027', 0);
		INSERT INTO leagues VALUES ('${L}', 'SP27', 1, 0);
		INSERT INTO players (player_id, name, status, sort_order) VALUES ('P001', 'A', 'active', 0), ('P002', 'B', 'active', 1),
			('P003', 'C', 'active', 2), ('P004', 'D', 'inactive', 3), ('P005', 'E', 'active', 4), ('P006', 'F', 'active', 5);
		INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('${L}', 'T1', 'Red', 0), ('${L}', 'T2', 'Blue', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, status, home_score, away_score, sort_order) VALUES
			('${M1}', '${L}', 1, 'T1', 'T2', 'played', 1, 1, 0), ('${M2}', '${L}', 1, 'T2', 'T1', 'played', 0, 0, 1), ('${M3}', '${L}', 2, 'T1', 'T2', 'played', 0, 0, 2);
		INSERT INTO league_weeks (league_id, week, draft_version, approved_version, approved_at) VALUES ('${L}', 1, 5, 5, 'x'), ('${L}', 2, 2, 2, 'x'), ('${L}', 3, 0, NULL, NULL);
		INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES
			('${L}', 1, 'P001', 'T1', 2, 0), ('${L}', 1, 'P002', 'T1', 2, 1), ('${L}', 1, 'P003', 'T2', 2, 2), ('${L}', 1, 'P004', 'T2', 0, 3),
			('${L}', 2, 'P001', 'T1', 1, 4), ('${L}', 2, 'P002', 'T1', 1, 5), ('${L}', 2, 'P003', 'T2', 1, 6), ('${L}', 2, 'P004', 'T2', 0, 7), ('${L}', 2, 'P005', 'T2', 1, 8);
		INSERT INTO goal_events (client_id, match_id, for_team_id, minute, scorer_player_id, assist_player_id, sort_order) VALUES
			('goal-old-1', '${M1}', 'T1', 3, 'P001', 'P002', 0), ('goal-old-2', '${M1}', 'T2', 3, 'P003', NULL, 1);
		UPDATE publish_state SET published_version = 7;
		INSERT INTO accounts VALUES ('manager@x.test', 'M', 'manager', 'x', NULL), ('owner@x.test', 'O', 'owner', 'x', NULL);
	`);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		runSync() { return raw.prepare(sql).run(...args); },
	});
	const db = {
		prepare: (sql) => statement(sql), queries: 0,
		async batch(list) {
			db.queries += list.length;
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.runSync()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	const as = (email) => async (path, body) => {
		const res = await worker.fetch(new Request(`${LOCAL}/api/league/${path}`, body
			? { method: "POST", body: JSON.stringify(body), headers: { Origin: LOCAL, "X-Kicks-League": "1" } } : {}), { LEAGUE_DB: db, LEAGUE_DEV_EMAIL: email });
		return { status: res.status, data: await res.json() };
	};
	const all = (sql) => raw.prepare(sql).all().map((r) => ({ ...r }));
	// Everything but the one request under test: a refused one must leave all of it alone.
	const dump = () => JSON.stringify(["matches", "goal_events", "attendance", "league_weeks", "publish_state", "change_log", "players"].map((t) => all(`SELECT * FROM ${t} ORDER BY rowid`)));
	const site = () => JSON.parse(raw.prepare(SNAPSHOT).get().snapshot);
	return { raw, db, env: { LEAGUE_DB: db }, all, dump, site, owner: as("owner@x.test"), mgr: as("manager@x.test") };
}

let n = 0;
const fix = (over = {}) => ({ league: L, week: 1, seenVersion: 5, requestId: `request-${++n}`, reason: "영상 확인", ...over });
const goal = (over = {}) => ({ clientId: `goal-new-${++n}`, matchId: M1, forTeamId: "T1", minute: 5, scorerId: "P002", assistId: "P001", ownGoal: false, ...over });

test("one correction changes goals, attendance, a match and the scores together, and is logged", async () => {
	const t = setup();
	const replaced = goal({ replaces: "goal-old-1" });
	const r = await t.owner("correct", fix({
		goals: [replaced, goal({ forTeamId: "T1", scorerId: "P003", assistId: null, ownGoal: true, minute: 9 })], voids: ["goal-old-2"],
		attendance: [{ playerId: "P002", teamId: "T1", games: 1 }], matches: [{ matchId: M2, status: "cancelled" }],
	}));
	assert.deepEqual([r.status, r.data], [200, { status: "saved" }]);
	assert.deepEqual(t.all(`SELECT home_score h, away_score a, status s FROM matches WHERE week = 1 ORDER BY sort_order`),
		[{ h: 2, a: 0, s: "played" }, { h: null, a: null, s: "cancelled" }]);
	assert.deepEqual(t.all("SELECT client_id FROM goal_events WHERE voided_at IS NOT NULL ORDER BY 1").map((g) => g.client_id), ["goal-old-1", "goal-old-2"]);
	assert.equal(t.all(`SELECT sort_order s FROM goal_events WHERE client_id = '${replaced.clientId}'`)[0].s, 0, "a fixed goal keeps its place");
	assert.equal(t.all("SELECT games FROM attendance WHERE week = 1 AND player_id = 'P002'")[0].games, 1);
	assert.deepEqual(t.all("SELECT draft_version d, approved_version a, approved_at x FROM league_weeks WHERE week = 1"), [{ d: 6, a: 6, x: "x" }], "still confirmed");
	const site = t.site();
	assert.equal(site.published_version, 8);
	assert.equal(site.goal_events.length, 2);
	const log = t.all("SELECT table_name t, action a, account_id who, reason FROM change_log ORDER BY change_id");
	assert.deepEqual(log.map((x) => `${x.t}:${x.a}`).sort(), ["attendance:update", "goal_events:insert", "goal_events:insert", "goal_events:void", "goal_events:void", "league_weeks:update", "matches:update"]);
	assert.ok(log.every((x) => x.who === "owner@x.test" && x.reason === "영상 확인"));
	assert.deepEqual(t.all("SELECT before_json b FROM change_log WHERE action = 'void' ORDER BY row_key").map((x) => JSON.parse(x.b).scorer), ["P001", "P003"]);
	const week = t.all("SELECT before_json b, after_json a FROM change_log WHERE table_name = 'league_weeks'")[0];
	assert.deepEqual(JSON.parse(week.b).scores[0], { match_id: M1, home: 1, away: 1 });
	assert.deepEqual(JSON.parse(week.a).scores, [{ match_id: M1, home: 2, away: 0 }, { match_id: M2, home: null, away: null }]);
	assert.deepEqual(t.all("PRAGMA foreign_key_check"), []);
});

test("only the people who confirm a week can, and only same-origin", async () => {
	const t = setup(), before = t.dump();
	assert.equal((await t.mgr("correct", fix({ voids: ["goal-old-1"] }))).status, 403);
	assert.equal((await t.mgr("players")).status, 403);
	assert.equal((await t.mgr("player-name", { playerId: "P001", from: "A", name: "Z" })).status, 403);
	assert.equal(t.dump(), before);
	// The everyday routes still refuse a confirmed week, for the owner too.
	assert.equal((await t.owner("goal/void", { clientId: "goal-old-1" })).data.status, "week_closed");
	assert.equal((await t.owner("goal", { ...goal() })).data.status, "week_closed");
	assert.equal(t.dump(), before);
});

test("a stale screen changes nothing; the same request sent again is not a conflict", async () => {
	const t = setup();
	const first = fix({ voids: ["goal-old-1"] });
	assert.equal((await t.owner("correct", first)).data.status, "saved");
	const after = t.dump();
	assert.deepEqual((await t.owner("correct", first)).data, { status: "already_saved" });
	const late = await t.owner("correct", fix({ voids: ["goal-old-2"] }));
	assert.deepEqual([late.status, late.data.status], [409, "stale"]);
	assert.equal(t.dump(), after);
});

test("two corrections at the same moment: one goes in, whole; the other leaves nothing", async () => {
	const t = setup();
	const [a, b] = await Promise.all([t.owner("correct", fix({ goals: [goal()] })), t.owner("correct", fix({ voids: ["goal-old-1"], matches: [{ matchId: M2, status: "cancelled" }] }))]);
	assert.deepEqual([a.data.status, b.data.status].sort(), ["saved", "stale"]);
	assert.equal(t.site().published_version, 8);
	assert.equal(t.all("SELECT COUNT(DISTINCT write_id) n FROM change_log")[0].n, 1);
});

test("a correction that would break the week is refused whole, with the reason", async () => {
	const t = setup(), before = t.dump();
	const codes = async (over) => {
		const r = await t.owner("correct", fix(over));
		assert.equal(r.status, 409);
		assert.equal(t.dump(), before);
		return r.data.status === "blocked" ? r.data.problems.map((p) => p.code) : r.data.status;
	};
	assert.deepEqual(await codes({ attendance: [{ playerId: "P001", teamId: "T1", games: 0 }] }), ["scorer_marked_absent"]);
	assert.deepEqual(await codes({ matches: [{ matchId: M1, status: "cancelled" }] }), ["goal_in_cancelled_match", "goal_in_cancelled_match"]);
	assert.deepEqual(await codes({ goals: [goal({ scorerId: null, assistId: null })] }), ["unknown_scorer"]);
	assert.deepEqual(await codes({ goals: [goal({ scorerId: "P003", assistId: null })] }), ["goal_team_mismatch"]);
	assert.deepEqual(await codes({ goals: [goal({ minute: null })] }), ["goal_time_missing"]);
	assert.deepEqual(await codes({ goals: [goal({ minute: 13 })] }), ["goal_time_late"]);
	// Open weeks take the everyday entry, not this.
	assert.equal(await codes({ week: 3, seenVersion: 0, voids: ["goal-old-1"] }), "not_confirmed");
});

test("malformed or impossible changes are 400 and change nothing", async () => {
	const t = setup(), before = t.dump();
	for (const over of [
		{}, { voids: ["nope-nope"] }, { voids: ["goal-old-1", "goal-old-1"] }, { voids: "goal-old-1" }, { goals: [null] }, { goals: [goal({ matchId: M3 })] }, { goals: [goal({ clientId: "goal-old-1" })] },
		{ goals: [goal({ replaces: "goal-old-1" })], voids: ["goal-old-1"] }, { goals: [goal({ matchId: M2, replaces: "goal-old-1" })] }, { goals: [goal({ assistId: "P002" })] }, { goals: [goal({ forTeamId: "T9" })] },
		{ attendance: [{ playerId: "P001", teamId: "T1", games: 3 }] }, { attendance: [{ playerId: "P001", teamId: "T2", games: 2 }] }, { attendance: [{ playerId: "P999", teamId: "T1", games: 2 }] },
		{ matches: [{ matchId: M1, status: "scheduled" }] }, { matches: [{ matchId: M3, status: "cancelled" }] }, { voids: ["goal-old-1"], requestId: "x" }, { voids: ["goal-old-1"], seenVersion: "5" },
	]) assert.equal((await t.owner("correct", fix(over))).status, 400, JSON.stringify(over));
	assert.equal(t.dump(), before);
});

test("someone left off a confirmed week: the later weeks need them too, on the same team", async () => {
	const t = setup();
	const add = (playerId, teamId, week = 1, seenVersion = 5) => t.owner("correct", fix({ week, seenVersion, attendance: [{ playerId, teamId, games: week === 1 ? 2 : 0 }] }));
	assert.deepEqual((await add("P006", "T1")).data.problems, [{ level: "block", code: "later_week_missing", playerId: "P006", week: 2 }]);
	assert.deepEqual((await add("P005", "T1")).data.problems.map((p) => p.code), ["other_team"]);
	assert.equal((await add("P005", "T2")).data.status, "saved");
	assert.equal((await add("P006", "T1", 2, 2)).data.status, "saved", "the latest week first");
	assert.equal((await add("P006", "T1", 1, 6)).data.status, "saved");
});

test("a later week confirmed at that very moment, without the new person: the correction stays out", async () => {
	const t = setup();
	t.raw.exec("UPDATE league_weeks SET approved_at = NULL, approved_version = NULL WHERE week = 2");
	const batch = t.env.LEAGUE_DB.batch;
	let before;
	const meanwhile = (sql) => { t.env.LEAGUE_DB.batch = async (list) => { t.raw.exec(sql); before = t.dump(); return batch(list); }; };
	const add = async () => (await t.owner("correct", fix({ attendance: [{ playerId: "P006", teamId: "T1", games: 2 }] }))).data.status;
	meanwhile("UPDATE league_weeks SET approved_at = 'x' WHERE week = 2");
	assert.equal(await add(), "stale");
	assert.equal(t.dump(), before);
	// Or there, but on another team: that would need a recorded move.
	t.raw.exec("UPDATE league_weeks SET approved_at = NULL WHERE week = 2");
	const row = (team) => `INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('${L}', 2, 'P006', '${team}', 1, 20)
		ON CONFLICT (league_id, week, player_id) DO UPDATE SET team_id = excluded.team_id`;
	meanwhile(row("T2"));
	assert.equal(await add(), "stale");
	assert.equal(t.dump(), before);
	t.raw.exec(row("T1"));
	t.env.LEAGUE_DB.batch = batch;
	assert.equal(await add(), "saved");
});

test("a week kept as weekly totals can't be fixed here: its scores would be counted as 0", async () => {
	const t = setup();
	t.raw.exec("DELETE FROM goal_events");
	const before = t.dump();
	assert.equal((await t.owner(`week?league=${L}&week=1`)).data.byGoal, false);
	assert.equal((await t.owner("correct", fix({ attendance: [{ playerId: "P002", teamId: "T1", games: 0 }] }))).data.status, "not_by_goal");
	assert.equal(t.dump(), before);
});

test("an oddity that was there before doesn't stop another fix", async () => {
	const t = setup();
	t.raw.exec("UPDATE attendance SET games = 0 WHERE week = 1 AND player_id = 'P003'");
	assert.equal((await t.owner("correct", fix({ attendance: [{ playerId: "P002", teamId: "T1", games: 1 }] }))).data.status, "saved");
});

test("a whole week's changes stay within the free plan's 50 queries", async () => {
	const t = setup();
	const goals = Array.from({ length: 60 }, () => goal());
	assert.equal((await t.owner("correct", fix({ goals }))).data.status, "saved");
	assert.ok(t.db.queries < 20, String(t.db.queries));
	assert.equal(t.all(`SELECT home_score h FROM matches WHERE match_id = '${M1}'`)[0].h, 61);
	const orders = t.all("SELECT sort_order s FROM goal_events").map((r) => r.s);
	assert.equal(new Set(orders).size, orders.length);
});

test("confirming a week needs goal times that the data update takes", () => {
	const m = [{ match_id: M1, home_team_id: "T1", away_team_id: "T2", status: "played" }];
	const squad = [{ player_id: "P001", team_id: "T1", games: 1 }];
	const codes = (...times) => weekProblems(m, times.map(([minute, elapsed_s], i) => ({ client_id: `g${i}`, match_id: M1, for_team_id: "T1", scorer_player_id: "P001", own_goal: 0, minute, elapsed_s })), squad).map((p) => p.code);
	assert.deepEqual(codes([12, null], [13, 725], [15, 900]), [], "a little after the clock is fine");
	assert.deepEqual(codes([null, null], [null, null]), [], "no times at all");
	assert.deepEqual(codes([3, null], [null, null]), ["goal_time_missing"]);
	assert.deepEqual(codes([13, null], [16, 901]), ["goal_time_late", "goal_time_late"]);
});

test("a name is fixed once, logged, and raises the version", async () => {
	const t = setup();
	const list = (await t.owner("players")).data.players;
	assert.deepEqual(list.find((p) => p.player_id === "P004"), { player_id: "P004", name: "D", status: "inactive" });
	const r = await t.owner("player-name", { playerId: "P001", from: "A", name: "  새  이름 " });
	assert.deepEqual(r.data, { status: "saved", name: "새 이름" });
	assert.equal(t.site().players[0].name, "새 이름");
	assert.equal(t.site().published_version, 8);
	const log = t.all("SELECT * FROM change_log");
	assert.deepEqual([log.length, log[0].table_name, log[0].row_key, log[0].account_id, log[0].before_json, log[0].after_json],
		[1, "players", "P001", "owner@x.test", '{"name":"A"}', '{"name":"새 이름"}']);
	// Sent again, someone else's name, an old screen, nobody: nothing more happens.
	const before = t.dump();
	assert.equal((await t.owner("player-name", { playerId: "P001", from: "A", name: "새 이름" })).data.status, "saved");
	assert.equal((await t.owner("player-name", { playerId: "P002", from: "B", name: "C" })).data.status, "name_taken");
	assert.equal((await t.owner("player-name", { playerId: "P001", from: "A", name: "G" })).data.status, "changed_elsewhere");
	assert.equal((await t.owner("player-name", { playerId: "P999", from: "A", name: "G" })).status, 404);
	assert.equal(t.dump(), before);
});

test("names: letters in any language, no quotes or markup", () => {
	for (const ok of ["홍길동", "Luka Modrić", "O'Neil", "Jean-Luc", "김 A."]) assert.equal(cleanName(ok), ok);
	for (const bad of ["", " ", "a\"b", "a\\b", "<b>", "(x)", "1st", "가".repeat(31), null, 3]) assert.equal(cleanName(bad), null);
});
