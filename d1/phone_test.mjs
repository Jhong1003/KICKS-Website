// A throwaway league on the real kicks-league D1, for trying /admin on a
// phone from start to finish (kick-off, goals, attendance, 확정).
//
//   node d1/phone_test.mjs setup     add league ZZ98-L1 (3 teams of 3 real players)
//   node d1/phone_test.mjs cleanup   remove it and everything written to it
//
// Week 1 is already 확정 with everyone present, so week 2 opens with last
// week's squad, the way a real week does. Setup saves published_version and
// the last change_log id in d1/out/, and cleanup puts both back, so the test
// leaves no trace. FA26 data is never touched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const L = "ZZ98-L1";
const SAVED = "d1/out/phone-test-before.json";

function sql(command) {
	const out = execFileSync("npx", ["wrangler", "d1", "execute", "kicks-league", process.env.PHONE_TEST_LOCAL ? "--local" : "--remote", "--json", "--command", command],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return JSON.parse(out).flatMap((r) => r.results ?? []);
}

const CLEANUP = `
	DELETE FROM goal_events WHERE match_id IN (SELECT match_id FROM matches WHERE league_id = '${L}');
	DELETE FROM attendance WHERE league_id = '${L}';
	DELETE FROM league_weeks WHERE league_id = '${L}';
	DELETE FROM matches WHERE league_id = '${L}';
	DELETE FROM teams WHERE league_id = '${L}';
	DELETE FROM leagues WHERE league_id = '${L}';
	DELETE FROM seasons WHERE season_id = 'ZZ98';`;

const action = process.argv[2];

if (action === "setup") {
	if (existsSync(SAVED)) {
		console.log("A test league is already set up. Run cleanup first.");
		process.exit(1);
	}
	const before = sql("SELECT (SELECT published_version FROM publish_state WHERE id = 1) AS pv, (SELECT COALESCE(MAX(change_id), 0) FROM change_log) AS cl")[0];
	mkdirSync("d1/out", { recursive: true });
	writeFileSync(SAVED, JSON.stringify(before));
	// Nine current players, in the order the club lists them.
	const players = sql("SELECT player_id FROM players WHERE status = 'active' ORDER BY sort_order LIMIT 9").map((r) => r.player_id);
	if (players.length < 9) throw new Error("needs nine active players in kicks-league");
	const teamOf = (i) => `T${(i % 3) + 1}`;
	const M = (w, n) => `${L}-W0${w}-M0${n}`;
	sql(`
		INSERT INTO seasons VALUES ('ZZ98', 'Phone test', 98);
		INSERT INTO leagues VALUES ('${L}', 'ZZ98', 1, 98);
		INSERT INTO teams (league_id, team_id, name, color, sort_order) VALUES
			('${L}', 'T1', '테스트 레드', '#d64545', 980), ('${L}', 'T2', '테스트 블루', '#2f6fd6', 981), ('${L}', 'T3', '테스트 옐로', '#c99a00', 982);
		INSERT INTO league_weeks (league_id, week, approved_at, approved_by) VALUES ('${L}', 1, datetime('now'), 'phone-test');
		INSERT INTO league_weeks (league_id, week) VALUES ('${L}', 2);
		INSERT INTO matches (match_id, league_id, week, round, home_team_id, away_team_id, status, home_score, away_score, sort_order) VALUES
			('${M(1, 1)}', '${L}', 1, 1, 'T1', 'T2', 'played', 0, 0, 980);
		INSERT INTO matches (match_id, league_id, week, round, home_team_id, away_team_id, sort_order) VALUES
			('${M(2, 1)}', '${L}', 2, 1, 'T1', 'T2', 981), ('${M(2, 2)}', '${L}', 2, 1, 'T2', 'T3', 982), ('${M(2, 3)}', '${L}', 2, 1, 'T3', 'T1', 983);
		INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES
			${players.map((p, i) => `('${L}', 1, '${p}', '${teamOf(i)}', 1, ${980 + i})`).join(",\n\t\t\t")};`);
	console.log(`OK: test league ${L} is ready. Open kicksuiuc.com/admin, pick "ZZ98 League 1", week 2.`);
} else if (action === "cleanup") {
	if (!existsSync(SAVED)) {
		console.log("No saved state: nothing to clean up (or it was already cleaned).");
		process.exit(0);
	}
	const before = JSON.parse(readFileSync(SAVED, "utf8"));
	sql(`DELETE FROM change_log WHERE change_id > ${before.cl};` + CLEANUP +
		`UPDATE publish_state SET published_version = ${before.pv} WHERE id = 1;`);
	const after = sql(`SELECT (SELECT published_version FROM publish_state WHERE id = 1) AS pv,
		(SELECT COUNT(*) FROM matches WHERE league_id = '${L}') AS left_over`)[0];
	if (after.pv === before.pv && after.left_over === 0) rmSync(SAVED);
	console.log(`OK: test league removed. published_version ${after.pv}, test rows left ${after.left_over}.`);
} else {
	console.log("Usage: node d1/phone_test.mjs setup | cleanup");
	process.exit(1);
}
