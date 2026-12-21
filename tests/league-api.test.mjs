// /api/league through the real Worker entry, against SQLite with
// migrations-league applied (a D1 stand-in whose batch() is one transaction,
// as D1's is). The write rules themselves are in league-writes.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { verifyAccessJwt, weekProblems } from "../functions/api/league.js";

// Every league migration, in order.
const MIGRATIONS = new URL("../migrations-league/", import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(f, MIGRATIONS), "utf8")).join("\n");
const L = "SP27-L1", M1 = "SP27-L1-W01-M01", M2 = "SP27-L1-W01-M02";

function leagueDb() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	db.exec(`
		INSERT INTO seasons VALUES ('SP27', 'Spring 2027', 0);
		INSERT INTO leagues VALUES ('${L}', 'SP27', 1, 0);
		INSERT INTO players (player_id, name, status, sort_order) VALUES
			('P001', 'A', 'active', 0), ('P002', 'B', 'active', 1), ('P003', 'C', 'active', 2), ('P004', 'D', 'inactive', 3);
		INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('${L}', 'T1', 'Red', 0), ('${L}', 'T2', 'Blue', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES
			('${M1}', '${L}', 1, 'T1', 'T2', 0), ('${M2}', '${L}', 1, 'T2', 'T1', 1);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 1);
		INSERT INTO accounts VALUES ('manager@x.com', 'Manager', 'manager', 'x', NULL),
			('owner@x.com', 'Owner', 'owner', 'x', NULL), ('gone@x.com', 'Gone', 'manager', 'x', '2027-01-01');
	`);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return db.prepare(sql).get(...args) ?? null; },
		async all() { return { results: db.prepare(sql).all(...args) }; },
		async run() { const { changes } = db.prepare(sql).run(...args); return { meta: { changes: Number(changes) } }; },
		runSync() { return db.prepare(sql).run(...args); },
	});
	return {
		raw: db,
		prepare: (sql) => statement(sql),
		async batch(list) {
			db.exec("BEGIN");
			try { const out = list.map((s) => s.runSync()); db.exec("COMMIT"); return out; }
			catch (e) { db.exec("ROLLBACK"); throw e; }
		},
	};
}

const LOCAL = "http://localhost:8787";
function client(env, email, origin = LOCAL) {
	const e = { ...env, LEAGUE_DEV_EMAIL: email };
	return async (path, body, extra = {}) => {
		const init = body
			? { method: "POST", body: JSON.stringify(body), headers: { Origin: origin, "X-Kicks-League": "1", "Content-Type": "application/json", ...extra } }
			: { headers: extra };
		const res = await worker.fetch(new Request(`${origin}/api/league/${path}`, init), e);
		return { status: res.status, data: await res.json() };
	};
}

const setup = () => {
	const env = { LEAGUE_DB: leagueDb(), ASSETS: { fetch() { throw Error("no assets"); } } };
	return { env, mgr: client(env, "manager@x.com"), owner: client(env, "Owner@X.com") };
};
const goal = (over = {}) => ({ clientId: "phone-goal-0001", matchId: M1, forTeamId: "T1", minute: 3, scorerId: "P001", assistId: "P002", ownGoal: false, ...over });

test("only signed-in, enabled accounts get in", async () => {
	const { env } = setup();
	assert.equal((await client(env, undefined)("me")).status, 401);
	assert.equal((await client(env, "stranger@x.com")("me")).status, 401);
	assert.equal((await client(env, "gone@x.com")("me")).status, 401, "disabled account");
	assert.deepEqual((await client(env, "manager@x.com")("me")).data, { email: "manager@x.com", role: "manager", name: "Manager", canCorrect: false });
});

test("the dev stand-in email only works from localhost", async () => {
	const { env } = setup();
	const remote = client(env, "owner@x.com", "https://kicksuiuc.com");
	assert.equal((await remote("me")).status, 401);
});

test("writes need same-origin and the X-Kicks-League header", async () => {
	const { env, mgr } = setup();
	assert.equal((await mgr("goal", goal(), { Origin: "https://evil.example" })).status, 403);
	assert.equal((await mgr("goal", goal(), { "X-Kicks-League": "0" })).status, 403);
	assert.equal((await mgr("goal", goal())).status, 200);
	assert.equal(env.LEAGUE_DB.raw.prepare("SELECT COUNT(*) AS n FROM goal_events").get().n, 1);
});

test("a goal: saved, then a resend reports the earlier save", async () => {
	const { mgr } = setup();
	assert.equal((await mgr("goal", goal())).data.status, "saved");
	const again = await mgr("goal", goal());
	assert.equal(again.status, 200);
	assert.equal(again.data.status, "already_saved");
	const clash = await mgr("goal", goal({ scorerId: "P003" }));
	assert.equal(clash.status, 409);
	assert.equal(clash.data.status, "conflict");
});

test("bad goals are refused before touching the database", async () => {
	const { mgr } = setup();
	for (const bad of [
		goal({ clientId: "short" }), goal({ matchId: "nope" }), goal({ forTeamId: "T9" }),
		goal({ scorerId: "P999" }), goal({ assistId: "P001" }), goal({ minute: 0 }), goal({ minute: 2.5 }),
	]) {
		assert.equal((await mgr("goal", bad)).status, 400, JSON.stringify(bad));
	}
	assert.equal((await mgr("goal", goal({ scorerId: null, assistId: null }))).data.status, "saved", "scorer unknown is allowed in a draft");
});

test("only the owner approves, at the version they saw", async () => {
	const { env, mgr, owner } = setup();
	await mgr("goal", goal({ assistId: null }));
	for (const m of [M1, M2]) await mgr("match-status", { matchId: m, status: "played", from: "scheduled" });
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	const week = (await mgr(`week?league=${L}&week=1`)).data;
	assert.equal((await mgr("approve", { league: L, week: 1, seenVersion: week.draftVersion })).status, 403);
	await mgr("goal", goal({ clientId: "phone-goal-0002", minute: 9, assistId: null }));
	const stale = await owner("approve", { league: L, week: 1, seenVersion: week.draftVersion });
	assert.equal(stale.status, 409);
	assert.equal(stale.data.status, "stale");
	const before = env.LEAGUE_DB.raw.prepare("SELECT published_version AS v FROM publish_state").get().v;
	const ok = await owner("approve", { league: L, week: 1, seenVersion: stale.data.draftVersion });
	assert.equal(ok.status, 200);
	assert.equal(ok.data.publishedVersion, before + 1, "확정 raises it once more");
	const late = await mgr("goal", goal({ clientId: "phone-goal-0003", minute: 11 }));
	assert.equal(late.status, 409);
	assert.equal(late.data.status, "week_closed");
});

test("a goal timed to the second keeps the seconds and gets its minute from them", async () => {
	const { env, mgr } = setup();
	const g = goal({ clientId: "phone-goal-0009", minute: null, elapsedS: 320 });
	assert.equal((await mgr("goal", g)).data.status, "saved");
	const row = env.LEAGUE_DB.raw.prepare("SELECT minute, elapsed_s FROM goal_events WHERE client_id = 'phone-goal-0009'").get();
	assert.deepEqual({ ...row }, { minute: 6, elapsed_s: 320 }, "5'20\" is the 6th minute");
	assert.equal((await mgr("goal", g)).data.status, "already_saved");
	assert.equal((await mgr("goal", { ...g, elapsedS: 330 })).data.status, "conflict", "a different time is a different goal record");
	assert.equal((await mgr("goal", { ...g, clientId: "phone-goal-0010", elapsedS: 3601 })).status, 400);
});

test("a blocked approval says why", async () => {
	const { mgr, owner } = setup();
	await mgr("goal", goal({ scorerId: null, assistId: null }));
	const week = (await owner(`week?league=${L}&week=1`)).data;
	const res = await owner("approve", { league: L, week: 1, seenVersion: week.draftVersion });
	assert.equal(res.data.status, "blocked");
	assert.deepEqual(res.data.problems.map((p) => p.code).sort(), ["attendance_missing", "match_not_finished", "match_not_finished", "unknown_scorer"]);
});

test("attendance: saved, unchanged on resend, and the week offers last week's squad before anyone is marked", async () => {
	const { env, mgr } = setup();
	const a = { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null };
	assert.equal((await mgr("attendance", a)).data.status, "saved");
	assert.equal((await mgr("attendance", a)).data.status, "unchanged");
	env.LEAGUE_DB.raw.exec(`INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);
		INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('${L}', 1, 'P004', 'T2', 6, 9);`);
	const w2 = (await mgr(`week?league=${L}&week=2`)).data;
	assert.equal(w2.squadFromWeek, 1);
	assert.deepEqual(w2.squad.map((s) => [s.player_id, s.team_id, s.games]), [["P001", "T1", null]], "inactive players are left out");
});

test("week 1 offers the league's drawn roster, unmarked, until people are marked", async () => {
	const { env, mgr } = setup();
	env.LEAGUE_DB.raw.exec(`INSERT INTO league_rosters (league_id, player_id, team_id, sort_order) VALUES
		('${L}', 'P001', 'T1', 0), ('${L}', 'P002', 'T2', 1), ('${L}', 'P004', 'T2', 2);`);
	let w = (await mgr(`week?league=${L}&week=1`)).data;
	assert.equal(w.squadFromWeek, 0);
	assert.deepEqual(w.squad.map((s) => [s.player_id, s.games]), [["P001", null], ["P002", null]], "inactive P004 left out");
	assert.deepEqual(w.problems.filter((p) => p.code === "attendance_missing").length, 1);
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	w = (await mgr(`week?league=${L}&week=1`)).data;
	assert.deepEqual(w.squad.map((s) => [s.player_id, s.games]), [["P001", 6], ["P002", null]]);
	assert.deepEqual(w.problems.filter((p) => p.code === "attendance_unmarked").map((p) => [p.teamId, p.count]), [["T2", 1]]);
});

test("weekProblems flags goals that don't fit the week's attendance", () => {
	const matches = [{ match_id: M1, home_team_id: "T1", away_team_id: "T2", status: "played" }];
	const attendance = [{ player_id: "P001", team_id: "T1", games: 6 }, { player_id: "P002", team_id: "T2", games: 0 },
		{ player_id: "P005", team_id: "T2", games: 6 }];
	const g = (o) => ({ client_id: "c", match_id: M1, for_team_id: "T1", scorer_player_id: "P001", own_goal: 0, voided_at: null, ...o });
	const codes = (goals) => weekProblems(matches, goals, attendance).map((p) => p.code);
	assert.deepEqual(codes([g()]), []);
	assert.deepEqual(codes([g({ for_team_id: "T2" })]), ["goal_team_mismatch"]);
	assert.deepEqual(codes([g({ own_goal: 1, for_team_id: "T2" })]), [], "an own goal counts for the other side");
	assert.deepEqual(codes([g({ scorer_player_id: "P002", for_team_id: "T2" })]), ["scorer_marked_absent"]);
	assert.deepEqual(codes([g({ scorer_player_id: "P003" })]), ["scorer_not_marked_present"]);
	assert.deepEqual(codes([g({ assist_player_id: "P002" })]), ["assist_not_present"], "assist marked absent");
	assert.deepEqual(codes([g({ assist_player_id: "P005" })]), ["assist_team_mismatch"], "assist on the other team");
	assert.deepEqual(codes([g({ assist_player_id: "P003" })]), ["assist_not_present"], "assist not marked at all");
	const cancelled = [{ ...matches[0], status: "cancelled" }];
	assert.deepEqual(weekProblems(cancelled, [g()], attendance).map((p) => p.code), ["goal_in_cancelled_match"]);
	assert.ok(weekProblems(matches, [g({ for_team_id: "T2" })], attendance).every((p) => p.level === "block"), "these all stop 확정");
	assert.deepEqual(codes([g({ voided_at: "x", scorer_player_id: null })]), [], "voided goals are ignored");
});

test("확정 is refused on the server while a goal doesn't fit attendance; a normal own goal passes", async () => {
	const { mgr, owner } = setup();
	for (const m of [M1, M2]) await mgr("match-status", { matchId: m, status: "played", from: "scheduled" });
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	await mgr("attendance", { league: L, week: 1, playerId: "P002", teamId: "T2", games: 0, from: null });
	await mgr("goal", goal({ assistId: "P002" })); // assist marked absent
	let w = (await owner(`week?league=${L}&week=1`)).data;
	let res = await owner("approve", { league: L, week: 1, seenVersion: w.draftVersion });
	assert.equal(res.status, 409);
	assert.equal(res.data.status, "blocked");
	assert.deepEqual(res.data.problems.map((p) => p.code), ["assist_not_present"]);
	// Fix it in one step, then add an own goal by P001 (counts for T2): approval goes through.
	await mgr("goal/replace", { ...goal({ clientId: "phone-goal-0002", assistId: null }), oldClientId: "phone-goal-0001", reason: "도움 잘못" });
	await mgr("goal", goal({ clientId: "phone-goal-0003", forTeamId: "T2", assistId: null, ownGoal: true, minute: 8 }));
	w = (await owner(`week?league=${L}&week=1`)).data;
	res = await owner("approve", { league: L, week: 1, seenVersion: w.draftVersion });
	assert.equal(res.data.status, "approved", JSON.stringify(res.data));
});

test("goal/replace saves the corrected goal and voids the old one together, or changes nothing", async () => {
	const { env, mgr, owner } = setup();
	const row = (c) => env.LEAGUE_DB.raw.prepare("SELECT voided_at, void_reason FROM goal_events WHERE client_id = ?").get(c);
	await mgr("goal", goal());
	const fix = { ...goal({ clientId: "phone-goal-0002", minute: 4, assistId: null }), oldClientId: "phone-goal-0001", reason: "시간 고침" };
	const r1 = await mgr("goal/replace", fix);
	assert.equal(r1.data.status, "saved");
	assert.equal(row("phone-goal-0001").void_reason, "시간 고침");
	assert.equal(row("phone-goal-0002").voided_at, null);
	assert.equal((await mgr("goal/replace", fix)).data.status, "already_saved", "a resend is one fix");
	assert.equal(env.LEAGUE_DB.raw.prepare("SELECT COUNT(*) AS n FROM goal_events WHERE voided_at IS NULL").get().n, 1);
	// A new goal that fails validation: refused, the old one stays live.
	const bad = await mgr("goal/replace", { ...goal({ clientId: "phone-goal-0003", scorerId: "P999" }), oldClientId: "phone-goal-0002" });
	assert.equal(bad.status, 400);
	assert.equal(row("phone-goal-0002").voided_at, null);
	// Fixing a goal someone already voided: nothing is added.
	const gone = await mgr("goal/replace", { ...goal({ clientId: "phone-goal-0004" }), oldClientId: "phone-goal-0001" });
	assert.equal(gone.data.status, "old_gone");
	assert.equal(row("phone-goal-0004"), undefined);
	// The owner approves first: a late fix changes nothing.
	for (const m of [M1, M2]) await mgr("match-status", { matchId: m, status: "played", from: "scheduled" });
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	const w = (await owner(`week?league=${L}&week=1`)).data;
	assert.equal((await owner("approve", { league: L, week: 1, seenVersion: w.draftVersion })).data.status, "approved");
	const late = await mgr("goal/replace", { ...goal({ clientId: "phone-goal-0005", minute: 9, assistId: null }), oldClientId: "phone-goal-0002" });
	assert.equal(late.data.status, "week_closed");
	assert.equal(row("phone-goal-0002").voided_at, null, "the approved goal is untouched");
	assert.equal(row("phone-goal-0005"), undefined);
	// Fixing a goal that never reached the server.
	assert.equal((await mgr("goal/replace", { ...goal({ clientId: "phone-goal-0006" }), oldClientId: "phone-goal-0099" })).data.status, "not_found");
});

test("an old attendance or status request sent late never undoes a newer change", async () => {
	const { env, mgr } = setup();
	const games = () => env.LEAGUE_DB.raw.prepare("SELECT games FROM attendance WHERE player_id = 'P001'").get().games;
	const first = { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null };
	assert.equal((await mgr("attendance", first)).data.status, "saved");
	assert.equal((await mgr("attendance", { ...first, games: 0, from: { games: 6, teamId: "T1" } })).data.status, "saved");
	const replay = await mgr("attendance", first);
	assert.equal(replay.status, 409);
	assert.equal(replay.data.status, "changed_elsewhere");
	assert.deepEqual(replay.data.now, { games: 0, teamId: "T1" });
	assert.equal(games(), 0, "the newer value stays");
	assert.equal((await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6 })).status, 400, "from is required");
	assert.equal((await mgr("match-status", { matchId: M1, status: "played", from: "scheduled" })).data.status, "saved");
	assert.equal((await mgr("match-status", { matchId: M1, status: "cancelled", from: "scheduled" })).data.status, "changed_elsewhere");
	assert.equal((await mgr("match-status", { matchId: M1, status: "played", from: "scheduled" })).data.status, "unchanged", "a resend of the same change");
	assert.equal((await mgr("match-status", { matchId: M1, status: "played" })).status, 400, "from is required");
});

// --- Access JWT -------------------------------------------------------------

async function signer() {
	const { privateKey, publicKey } = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
	const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1", alg: "RS256" };
	const b64 = (x) => Buffer.from(typeof x === "string" ? x : new Uint8Array(x)).toString("base64url");
	const sign = async (payload, kid = "k1") => {
		const head = b64(JSON.stringify({ alg: "RS256", kid })), body = b64(JSON.stringify(payload));
		const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`));
		return `${head}.${body}.${b64(sig)}`;
	};
	return { keys: [jwk], sign };
}

test("Access JWTs: right team, audience and time only", async () => {
	const { keys, sign } = await signer();
	const env = { ACCESS_TEAM_DOMAIN: "https://kicks.cloudflareaccess.com", ACCESS_AUD: "aud123" };
	const good = { iss: env.ACCESS_TEAM_DOMAIN, aud: ["aud123"], email: "Owner@X.com", exp: Math.floor(Date.now() / 1000) + 600 };
	assert.equal(await verifyAccessJwt(await sign(good), env, keys), "owner@x.com");
	assert.equal(await verifyAccessJwt(await sign({ ...good, aud: ["other"] }), env, keys), null);
	assert.equal(await verifyAccessJwt(await sign({ ...good, iss: "https://evil.cloudflareaccess.com" }), env, keys), null);
	assert.equal(await verifyAccessJwt(await sign({ ...good, exp: 1 }), env, keys), null);
	assert.equal(await verifyAccessJwt(await sign(good, "unknown-kid"), env, keys), null);
	const t = await sign(good);
	assert.equal(await verifyAccessJwt(t.slice(0, -4) + "AAAA", env, keys), null, "tampered signature");
	assert.equal(await verifyAccessJwt("not.a.jwt", env, keys), null);
});

test("확정 is refused while someone is marked for another team than last week, with no listed move", async () => {
	const { env, mgr, owner } = setup();
	const W2 = "SP27-L1-W02-M01";
	env.LEAGUE_DB.raw.exec(`INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES ('${W2}', '${L}', 2, 'T1', 'T2', 2);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);`);
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	await mgr("attendance", { league: L, week: 1, playerId: "P002", teamId: "T2", games: 6, from: null });
	for (const m of [M1, M2]) await mgr("match-status", { matchId: m, status: "played", from: "scheduled" });
	assert.equal((await owner("approve", { league: L, week: 1, seenVersion: (await owner(`week?league=${L}&week=1`)).data.draftVersion })).status, 200);
	await mgr("attendance", { league: L, week: 2, playerId: "P001", teamId: "T1", games: 6, from: null });
	await mgr("attendance", { league: L, week: 2, playerId: "P002", teamId: "T1", games: 6, from: null });
	await mgr("match-status", { matchId: W2, status: "played", from: "scheduled" });
	const week = (await owner(`week?league=${L}&week=2`)).data;
	assert.deepEqual(week.problems.filter((p) => p.code === "team_moved"), [{ level: "block", code: "team_moved", playerId: "P002" }]);
	const refused = await owner("approve", { league: L, week: 2, seenVersion: week.draftVersion });
	assert.equal(refused.status, 409);
	assert.equal(refused.data.status, "blocked");
	await mgr("attendance", { league: L, week: 2, playerId: "P002", teamId: "T2", games: 6, from: { games: 6, teamId: "T1" } });
	const fixed = (await owner(`week?league=${L}&week=2`)).data;
	assert.equal(fixed.problems.some((p) => p.code === "team_moved"), false);
	assert.equal((await owner("approve", { league: L, week: 2, seenVersion: fixed.draftVersion })).status, 200);
});

test("확정 checks a team move against the confirmed weeks too: an open week in between may never be shown", async () => {
	const { env, mgr, owner } = setup();
	env.LEAGUE_DB.raw.exec(`INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES
		('SP27-L1-W02-M01', '${L}', 2, 'T1', 'T2', 2), ('SP27-L1-W03-M01', '${L}', 3, 'T1', 'T2', 3);
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2), ('${L}', 3);`);
	await mgr("attendance", { league: L, week: 1, playerId: "P001", teamId: "T1", games: 6, from: null });
	await mgr("attendance", { league: L, week: 1, playerId: "P002", teamId: "T2", games: 6, from: null });
	for (const m of [M1, M2]) await mgr("match-status", { matchId: m, status: "played", from: "scheduled" });
	assert.equal((await owner("approve", { league: L, week: 1, seenVersion: (await owner(`week?league=${L}&week=1`)).data.draftVersion })).status, 200);
	// Week 2 stays open (its match never ends), with P002 already on T1, as in week 3.
	await mgr("attendance", { league: L, week: 2, playerId: "P002", teamId: "T1", games: 6, from: null });
	for (const p of ["P001", "P002"]) await mgr("attendance", { league: L, week: 3, playerId: p, teamId: "T1", games: 6, from: null });
	await mgr("match-status", { matchId: "SP27-L1-W03-M01", status: "played", from: "scheduled" });
	const week = (await owner(`week?league=${L}&week=3`)).data;
	assert.deepEqual(week.problems.filter((p) => p.code === "team_moved"), [{ level: "block", code: "team_moved", playerId: "P002" }]);
	assert.equal((await owner("approve", { league: L, week: 3, seenVersion: week.draftVersion })).data.status, "blocked");
});

