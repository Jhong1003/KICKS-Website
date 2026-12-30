// Made-up players, members and join requests for trying the recruiting page's 회원 tab on
// this computer (d1/recruit_dev.mjs, d1/recruit_local_worker.mjs,
// tests/members-tab.browser.mjs). Nobody real: the names say so.
import { startJoin, submitJoin, approveRequest } from "../src/lib/members/join.js";

const NAMES = ["김시험", "이가상", "박연습", "최견본", "정보기", "강모의", "조예시", "윤테스트", "장샘플", "임가짜", "한시범", "오연출", "서가정", "신모형", "권임시"];
/** The league's players as the local Worker shows them: [{ playerId, name, status }]. */
export const LOCAL_PLAYERS = Object.freeze([
	...NAMES.map((name, i) => ({ playerId: `P9${String(i + 1).padStart(2, "0")}`, name, status: "active" })),
	{ playerId: "P990", name: "안떠남", status: "inactive" },
]);

const MIN = 60_000;
/**
 * Members registered before and requests waiting: a meeting the evening before (8 whose name
 * is a player's, 2 newcomers, two accounts with one name, one whose player is linked, one
 * with a staff member's address) and 2 earlier that day. `H` is the made-up president.
 */
export async function seedLocalMembers(db, season, { memberId, email }, now = Date.now()) {
	if (await db.prepare("SELECT 1 AS x FROM member_players").first()) return;
	const day = new Date(now - 86400_000).toISOString().slice(0, 10);
	const evening = Date.parse(`${day}T01:00:00Z`), noon = evening - 7 * 60 * MIN;
	const ctx = { actor: { memberId }, actorEmail: email, season, players: LOCAL_PLAYERS };
	let n = 0;
	const ask = async (name, at, address = null) => {
		const k = `m${++n}`;
		const s = await startJoin(db, { sub: `local-${k}`, email: address ?? `${k}@example.test`, season, now: at });
		await submitJoin(db, { ticket: s.ticket, name, now: at });
		return (await db.prepare("SELECT request_id FROM join_requests WHERE sub = ?1").bind(`local-${k}`).first()).request_id;
	};
	for (const [name, playerId] of [["서가정", "P913"], ["신모형", "P914"], ["권임시", "P915"], ["민신입", null]]) {
		await approveRequest(db, { requestId: await ask(name, noon - 60 * MIN), playerId }, { ...ctx, now: noon - 30 * MIN });
	}
	// 권임시 also has a hand-drawn original (내 캐릭터): only they get to pick it.
	await db.prepare("INSERT INTO member_originals (member_id, drawing, updated_at) SELECT member_id, '1', ?1 FROM member_players WHERE player_id = 'P915'").bind(new Date(noon).toISOString()).run();
	await ask("한시범", noon);
	await ask("문신입", noon + 12 * MIN);
	for (const [i, name] of ["김시험", "이가상", "박연습", "최견본", "정보기", "강모의", "조예시", "윤테스트"].entries()) await ask(name, evening + (i + 2) * MIN);
	await ask("배신입", evening + 5 * MIN);
	await ask("New Player", evening + 7 * MIN);
	await ask("장샘플", evening + 8 * MIN);
	await ask("장샘플", evening + 11 * MIN);
	await ask("서가정", evening + 12 * MIN);
	await ask("임가짜", evening + 13 * MIN, "md@example.test");
}

/**
 * A made-up league for trying My KICKS (/my/) on this computer, only ever handed to the local
 * Worker (it carries the current season's id because /my/ looks for this semester's weeks; the
 * teams, players and scores are all made up). Three teams of the made-up players,
 * weeks 1–2 approved, week 3 on the first Saturday three or more days ahead (answers still open), week 4 after it. Shaped
 * like the generated files (player_profiles.json, leagues.json, matches.json, schedule.json,
 * league_table.json) so functions/api/my.js reads it exactly as it reads the real ones.
 */
export function localMyData(now = Date.now(), league = "SP27-L1") {
	const day = (n) => new Date(now + n * 86400_000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
	// Week 3 on the first Saturday at least three days ahead, so its answers are still open.
	const ahead = [3, 4, 5, 6, 7, 8, 9].find((n) => new Date(now + n * 86400_000).toLocaleDateString("en-US", { timeZone: "America/Chicago", weekday: "short" }) === "Sat");
	// Weeks 1 and 2 are played: from a Thursday to a Saturday, one week further back, or week 2 would be still to come.
	const weekDay = (week) => day(ahead + (week - 3) * 7 - (week < 3 && ahead >= 7 ? 7 : 0));
	const teams = [["T1", "블루 웨이브", "#1f6fd1"], ["T2", "레드 폭스", "#e03131"], ["T3", "골드 러시", "#f08c00"]].map(([team_id, name, color]) => ({ team_id, name, color }));
	const teamOf = (i) => teams[i % 3].team_id;
	const players = LOCAL_PLAYERS.filter((p) => p.status === "active");
	// Week 1 and 2: every pair three times. Made-up scores.
	const SCORES = [[2, 1], [0, 0], [3, 2], [1, 2], [2, 2], [4, 1], [1, 0], [0, 1], [2, 0]];
	const matches = [];
	for (const week of [1, 2, 3, 4]) {
		let round = 0;
		for (const [h, a] of [[0, 1], [1, 2], [0, 2], [0, 1], [1, 2], [0, 2], [0, 1], [1, 2], [0, 2]]) {
			round += 1;
			const played = week <= 2, sc = SCORES[(round + week) % 9];
			matches.push({ week, round, home_team_id: teams[h].team_id, away_team_id: teams[a].team_id, home_score: played ? sc[0] : null, away_score: played ? sc[1] : null,
				match_id: `${league}-W0${week}-M0${round}`, league, status: played ? "completed" : "scheduled", date: weekDay(week) });
		}
	}
	const profiles = players.map((p, i) => {
		const weekly = [1, 2].map((week) => {
			const games = (i + week) % 7 === 0 ? 0 : 6; // an absent week has no goals or assists
			return { week, team_id: teamOf(i), games, goals: games && (i * week) % 4, assists: games && (i + week) % 3, own_goals: 0 };
		});
		const sum = (k) => weekly.reduce((n, w) => n + w[k], 0);
		return { id: `local${String(i).padStart(3, "0")}`, player_id: p.playerId, name: p.name, avatar_initials: p.name.slice(-2), positions: ["MF"], status: "active",
			leagues: [{ league, current_team_id: teamOf(i), team_history: [], season_totals: { goals: sum("goals"), assists: sum("assists"), attacking_points: sum("goals") + sum("assists"),
				weeks_attended: weekly.filter((w) => w.games > 0).length, weeks_played: 2 }, weekly_stats: weekly, personal_best_week: null, play_style_tag: "Engine", badges: ["squad_member"] }] };
	});
	const leagues = [{ id: league, latest: true, started: true, teams, rules: { weeks: 4, final_week: 4, match_minutes: 12 } }];
	const schedule = [1, 2, 3, 4].map((week) => ({ date: weekDay(week), title: `${league} Week ${week}`, type: "league", league, week,
		time_ko: "오후 3:30~6:00", location: "예시 체육관 · 코트 2" }))
		.concat([{ date: day(9), title: "Board meeting", title_ko: "운영진 회의", type: "event" }]);
	const table = [["T1", 1, 9], ["T2", 2, 7], ["T3", 3, 5]].map(([team_id, rank, points]) => ({ league, rank, team_id, played: 12, points }));
	// 서가정 (m1) is a captain: only they, and 권임시 with an original, may put the armband on their character.
	const teamInfo = { [league]: { [teamOf(players.findIndex((p) => p.name === "서가정"))]: { captain: "서가정" } } };
	// What each team wears: two in vests (numbers 1 to 5 in each team), one in a uniform.
	const teamKits = { kits: { [league]: { T1: "vest-blue", T2: "burgundy", T3: "vest-yellow" } }, vest_numbers: { [league.split("-")[0]]: Object.fromEntries(players.map((p, i) => [p.playerId, Math.floor(i / 3) + 1])) } };
	return { profiles, leagues, matches, schedule, table, teamInfo, teamKits };
}
