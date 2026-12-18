// A throwaway league in the local test D1, for trying /admin from start to
// finish (kick-off, goals, attendance, 확정) on this computer.
//
//   node d1/phone_test.mjs setup [n]  add league ZZ98-L1 (3 teams of n made-up players, default 3)
//   node d1/phone_test.mjs cleanup   remove it and everything written to it
//
// Local only, like remote_write_test.mjs: d1/local_guard.mjs stops it if
// --remote is passed or wrangler.league-test.jsonc points anywhere but the
// local test database (.wrangler/test-state). After setup, `npm run build`,
// then `WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false npx wrangler dev
// --local -c wrangler.league-test.jsonc --persist-to .wrangler/test-state --var
// LEAGUE_DEV_EMAIL:phone-test-owner@kicks.local`
// and open http://localhost:8787/admin/. Trying it on a real phone needs its
// own test environment, which is not set up. Week 1 is already 확정 with
// everyone present, so week 2 opens with last week's squad, the way a real
// week does. Setup saves published_version and the last change_log id in
// d1/out/, and cleanup puts both back. The file name is kept from when this
// ran on the live D1.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { checkLocalOnly, LOCAL_ARGS, LOCAL_ENV, TEST_DB } from "./local_guard.mjs";

checkLocalOnly();

const L = "ZZ98-L1";
const SAVED = "d1/out/local-phone-test-before.json";
const OWNER = "phone-test-owner@kicks.local";

function sql(command) {
	const out = execFileSync("npx", ["wrangler", "d1", "execute", TEST_DB, ...LOCAL_ARGS, "--json", "--command", command],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: LOCAL_ENV });
	return JSON.parse(out).flatMap((r) => r.results ?? []);
}

const CLEANUP = `
	DELETE FROM goal_events WHERE match_id IN (SELECT match_id FROM matches WHERE league_id = '${L}');
	DELETE FROM attendance WHERE league_id = '${L}';
	DELETE FROM league_weeks WHERE league_id = '${L}';
	DELETE FROM matches WHERE league_id = '${L}';
	DELETE FROM teams WHERE league_id = '${L}';
	DELETE FROM leagues WHERE league_id = '${L}';
	DELETE FROM seasons WHERE season_id = 'ZZ98';
	DELETE FROM accounts WHERE account_id = '${OWNER}';`;

const action = process.argv[2];

if (action === "setup") {
	if (existsSync(SAVED)) {
		console.log("A test league is already set up. Run cleanup first.");
		process.exit(1);
	}
	execFileSync("npx", ["wrangler", "d1", "migrations", "apply", TEST_DB, ...LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: LOCAL_ENV });
	const perTeam = Number(process.argv[3] ?? 3);
	if (!Number.isInteger(perTeam) || perTeam < 1 || perTeam > 12) throw new Error("players per team: 1 to 12");
	const total = perTeam * 3;
	sql(`INSERT OR IGNORE INTO players (player_id, name, status, sort_order) VALUES
		${Array.from({ length: total }, (_, i) => `('ZZP${String(i + 11).padStart(2, "0")}', '테스트 선수 ${i + 11}', 'active', ${9911 + i})`).join(", ")};`);
	const before = sql("SELECT (SELECT published_version FROM publish_state WHERE id = 1) AS pv, (SELECT COALESCE(MAX(change_id), 0) FROM change_log) AS cl")[0];
	mkdirSync("d1/out", { recursive: true });
	writeFileSync(SAVED, JSON.stringify(before));
	// Made-up players, n per team.
	const players = sql(`SELECT player_id FROM players WHERE player_id LIKE 'ZZP%' AND sort_order >= 9911 ORDER BY sort_order LIMIT ${total}`).map((r) => r.player_id);
	if (players.length < total) throw new Error(`needs ${total} test players`);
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
			${players.map((p, i) => `('${L}', 1, '${p}', '${teamOf(i)}', 1, ${980 + i})`).join(",\n\t\t\t")};
		INSERT INTO accounts VALUES ('${OWNER}', 'Phone test', 'owner', datetime('now'), NULL);`);
	console.log(`OK: test league ${L} is ready in the local test D1. Start wrangler dev as above, open http://localhost:8787/admin/, pick "ZZ98 League 1", week 2.`);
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
