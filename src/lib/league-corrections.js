// Fixing what is already on the site: a confirmed (확정) week's records, and a player's
// name. Owner only (the same people who confirm a week); the routes are in
// functions/api/league.js. Like league-writes.js, each function gives the statements of
// ONE D1 batch with a fresh writeId.
//
// A confirmed week is never reopened, since the site would lose it until it is confirmed
// again. The screen collects the changes instead and sends them together; the server works
// out the week as it would be (planCorrection), refuses it if that breaks a rule, and then
// changes everything at once or nothing, at the draft_version the screen was looking at.
// Every correction raises published_version, so the next data update takes it, and leaves
// change_log rows: one per goal, attendance and match change, and one for the week.
//
// The number of statements doesn't grow with the number of changes (lists go in as JSON):
// a free-plan Worker may run only 50 queries a request.

/** Live goals of a match per side, from goal rows. */
const countFor = (goals, matchId, teamId) => goals.filter((g) => !g.voided_at && g.match_id === matchId && g.for_team_id === teamId).length;

/**
 * Was this week recorded goal by goal? Only then can it be fixed here: the scores are
 * counted again from the goals, and a week kept as weekly totals (FA26-L1) would become 0:0.
 */
export function recordedByGoal(matches, goals) {
	return matches.every((m) => m.status !== "played"
		|| (m.home_score === countFor(goals, m.match_id, m.home_team_id) && m.away_score === countFor(goals, m.match_id, m.away_team_id)));
}

/**
 * The week after a correction c = { goals: [{ clientId, matchId, forTeamId, minute, elapsedS,
 * scorerId, assistId, ownGoal, replaces }], voids: [clientId], attendance: [{ playerId, teamId,
 * games }], matches: [{ matchId, status }] }, or { error } when something in it doesn't fit the
 * week. `data` is readWeek's answer. Pure: the caller checks the result with weekProblems.
 */
export function planCorrection(data, c) {
	const live = new Map(data.goals.filter((g) => !g.voided_at).map((g) => [g.client_id, g]));
	const known = new Set(data.goals.map((g) => g.client_id));
	const match = new Map(data.matches.map((m) => [m.match_id, m]));
	const teams = new Set(data.teams.map((t) => t.team_id));
	const marked = new Map(data.attendance.map((a) => [a.player_id, a]));
	const people = new Map(data.players.map((p) => [p.player_id, p.name]));
	const gone = new Set();
	const drop = (id) => (live.has(id) && !gone.has(id) ? (gone.add(id), true) : false);

	for (const id of c.voids) if (!drop(id)) return { error: "goal_gone" };
	const added = [], used = new Set();
	for (const g of c.goals) {
		const m = match.get(g.matchId);
		if (!m || ![m.home_team_id, m.away_team_id].includes(g.forTeamId) || (g.scorerId && g.scorerId === g.assistId)) return { error: "bad_goal" };
		if (known.has(g.clientId) || used.has(g.clientId)) return { error: "bad_goal" };
		used.add(g.clientId);
		if (g.replaces && (live.get(g.replaces)?.match_id !== g.matchId || !drop(g.replaces))) return { error: "goal_gone" };
		added.push({
			client_id: g.clientId, match_id: g.matchId, for_team_id: g.forTeamId, minute: g.minute, elapsed_s: g.elapsedS,
			scorer_player_id: g.scorerId, assist_player_id: g.assistId, own_goal: g.ownGoal ? 1 : 0, voided_at: null,
		});
	}
	const attendance = new Map(data.attendance.map((a) => [a.player_id, a]));
	const newcomers = [];
	for (const a of c.attendance) {
		const before = marked.get(a.playerId);
		const most = data.matches.filter((m) => [m.home_team_id, m.away_team_id].includes(a.teamId)).length;
		if (!teams.has(a.teamId) || a.games > most || (!before && !people.has(a.playerId))) return { error: "bad_attendance" };
		// Moving someone to another team of the league is a transfer, not a typing mistake.
		if (before && before.team_id !== a.teamId) return { error: "bad_attendance" };
		if (!before) newcomers.push(a);
		attendance.set(a.playerId, { player_id: a.playerId, name: before?.name ?? people.get(a.playerId), team_id: a.teamId, games: a.games });
	}
	const status = new Map(c.matches.map((m) => [m.matchId, m.status]));
	if ([...status.keys()].some((id) => !match.has(id))) return { error: "bad_status" };
	const goals = [...data.goals.filter((g) => !g.voided_at && !gone.has(g.client_id)), ...added];
	const matches = data.matches.map((m) => ({ ...m, status: status.get(m.match_id) ?? m.status }));
	const list = [...attendance.values()];
	return {
		goals, matches, attendance: list, newcomers,
		squad: [...list, ...data.squad.filter((p) => !attendance.has(p.player_id))],
		scores: matches.map((m) => (m.status === "played"
			? { match_id: m.match_id, home: countFor(goals, m.match_id, m.home_team_id), away: countFor(goals, m.match_id, m.away_team_id) }
			: { match_id: m.match_id, home: null, away: null })),
	};
}

/**
 * Someone added to a confirmed week must fit the league's other weeks, or the next data
 * update stops: a row in every later confirmed week, and the same team as the weeks on
 * either side (a move between teams is recorded in transfers.json first).
 * `rows` = [{ player_id, week, team_id }] of the newcomers' other weeks in this league.
 */
export function newcomerProblems(newcomers, week, rows, confirmedWeeks) {
	const out = [];
	for (const a of newcomers) {
		const own = rows.filter((r) => r.player_id === a.playerId).sort((x, y) => x.week - y.week);
		const missing = confirmedWeeks.filter((w) => w > week && !own.some((r) => r.week === w));
		if (missing.length) out.push({ level: "block", code: "later_week_missing", playerId: a.playerId, week: Math.max(...missing) });
		const beside = [own.filter((r) => r.week < week).at(-1), own.find((r) => r.week > week)].filter(Boolean);
		if (beside.some((r) => r.team_id !== a.teamId)) out.push({ level: "block", code: "other_team", playerId: a.playerId });
	}
	return out;
}

/**
 * One correction of a confirmed week. p = { league, week, seenVersion, requestId, reason,
 * goals, voids, attendance, matches, newcomers, before, after (scores), writeId, by, at }.
 * The first statement moves the week on only from the version the screen saw, and only
 * while newcomerProblems would still find nothing (a later week may be confirmed right now); every other statement runs only where that happened.
 */
export function correctWeek(p) {
	const did = `EXISTS (SELECT 1 FROM league_weeks WHERE league_id = ?1 AND week = ?2 AND write_id = ?3)`;
	const key = [p.league, p.week, p.writeId];
	const goals = JSON.stringify(p.goals.map((g, i) => ({ ...g, ownGoal: g.ownGoal ? 1 : 0, i })));
	const voids = JSON.stringify([...p.voids, ...p.goals.map((g) => g.replaces).filter(Boolean)]);
	const attendance = JSON.stringify(p.attendance.map((a, i) => ({ ...a, i })));
	const matches = JSON.stringify(p.matches);
	// Bound numbers arrive as REAL, so a row key or a version in the log is cast (else "1.0").
	const count = (side) => `(SELECT COUNT(*) FROM goal_events g WHERE g.match_id = matches.match_id
		AND g.voided_at IS NULL AND g.for_team_id = matches.${side}_team_id)`;
	const f = (name) => `json_extract(j.value, '$.${name}')`;
	const changed = `FROM json_each(?6) j JOIN matches m ON m.match_id = ${f("matchId")} AND m.league_id = ?1 AND m.week = ?2
		WHERE m.status IS NOT ${f("status")} AND ${did}`;
	return [
		[
			`UPDATE league_weeks SET draft_version = draft_version + 1, approved_version = draft_version + 1, write_id = ?3
			WHERE league_id = ?1 AND week = ?2 AND draft_version = ?4 AND approved_at IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM json_each(?5) j JOIN league_weeks w ON w.league_id = ?1 AND w.week > ?2 AND w.approved_at IS NOT NULL
					WHERE NOT EXISTS (SELECT 1 FROM attendance a WHERE a.league_id = ?1 AND a.week = w.week AND a.player_id = ${f("playerId")}))
				AND NOT EXISTS (SELECT 1 FROM json_each(?5) j JOIN attendance a ON a.league_id = ?1 AND a.player_id = ${f("playerId")} AND a.team_id <> ${f("teamId")}
					WHERE a.week = (SELECT MAX(b.week) FROM attendance b WHERE b.league_id = ?1 AND b.player_id = a.player_id AND b.week < ?2)
						OR a.week = (SELECT MIN(b.week) FROM attendance b WHERE b.league_id = ?1 AND b.player_id = a.player_id AND b.week > ?2))`,
			[...key, p.seenVersion, JSON.stringify(p.newcomers)],
		],
		// A corrected goal keeps its place in the order, which decides between goals of the same minute.
		[
			`INSERT INTO goal_events (match_id, client_id, write_id, for_team_id, minute, scorer_player_id, assist_player_id,
				own_goal, sort_order, created_at, created_by, elapsed_s)
			SELECT ${f("matchId")}, ${f("clientId")}, ?3, ${f("forTeamId")}, ${f("minute")}, ${f("scorerId")}, ${f("assistId")}, ${f("ownGoal")},
				COALESCE((SELECT sort_order FROM goal_events o WHERE o.client_id = ${f("replaces")}),
					(SELECT COALESCE(MAX(sort_order), -1) FROM goal_events) + 1 + ${f("i")}), ?4, ?5, ${f("elapsedS")}
			FROM json_each(?6) j WHERE ${did}`,
			[...key, p.at, p.by, goals],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, after_json, reason, write_id)
			SELECT ?4, ?5, 'goal_events', ${f("clientId")}, 'insert', json_object('match_id', ${f("matchId")}, 'for_team_id', ${f("forTeamId")},
				'minute', ${f("minute")}, 'scorer', ${f("scorerId")}, 'assist', ${f("assistId")}, 'own_goal', ${f("ownGoal")},
				'elapsed_s', ${f("elapsedS")}, 'replaces', ${f("replaces")}), ?7, ?3
			FROM json_each(?6) j WHERE ${did}`,
			[...key, p.at, p.by, goals, p.reason],
		],
		[
			`UPDATE goal_events SET voided_at = ?4, void_reason = ?5, void_write_id = ?3
			WHERE client_id IN (SELECT value FROM json_each(?6)) AND voided_at IS NULL AND ${did}`,
			[...key, p.at, p.reason, voids],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, reason, write_id)
			SELECT ?4, ?5, 'goal_events', client_id, 'void', json_object('match_id', match_id, 'for_team_id', for_team_id, 'minute', minute,
				'scorer', scorer_player_id, 'assist', assist_player_id, 'own_goal', own_goal, 'elapsed_s', elapsed_s), ?6, ?3 FROM goal_events WHERE void_write_id = ?3 AND ${did}`,
			[...key, p.at, p.by, p.reason],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, reason, write_id)
			SELECT ?4, ?5, 'attendance', ?1 || '|' || CAST(?2 AS INTEGER) || '|' || ${f("playerId")}, CASE WHEN a.player_id IS NULL THEN 'insert' ELSE 'update' END,
				CASE WHEN a.player_id IS NOT NULL THEN json_object('team_id', a.team_id, 'games', a.games) END,
				json_object('team_id', ${f("teamId")}, 'games', ${f("games")}), ?7, ?3
			FROM json_each(?6) j LEFT JOIN attendance a ON a.league_id = ?1 AND a.week = ?2 AND a.player_id = ${f("playerId")}
			WHERE (a.games IS NOT ${f("games")} OR a.team_id IS NOT ${f("teamId")}) AND ${did}`,
			[...key, p.at, p.by, attendance, p.reason],
		],
		[
			`INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order, write_id)
			SELECT ?1, ?2, ${f("playerId")}, ${f("teamId")}, ${f("games")}, (SELECT COALESCE(MAX(sort_order), -1) FROM attendance) + 1 + ${f("i")}, ?3
			FROM json_each(?4) j WHERE ${did}
			ON CONFLICT (league_id, week, player_id) DO UPDATE
				SET team_id = excluded.team_id, games = excluded.games, write_id = excluded.write_id
				WHERE attendance.games IS NOT excluded.games OR attendance.team_id IS NOT excluded.team_id`,
			[...key, attendance],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, reason, write_id)
			SELECT ?4, ?5, 'matches', m.match_id, 'update', json_object('status', m.status), json_object('status', ${f("status")}), ?7, ?3 ${changed}`,
			[...key, p.at, p.by, matches, p.reason],
		],
		[
			`UPDATE matches SET status = (SELECT ${f("status")} FROM json_each(?4) j WHERE ${f("matchId")} = matches.match_id), write_id = ?3
			WHERE league_id = ?1 AND week = ?2 AND match_id IN (SELECT ${f("matchId")} FROM json_each(?4) j) AND ${did}`,
			[...key, matches],
		],
		[
			`UPDATE matches SET home_score = CASE WHEN status = 'played' THEN ${count("home")} END,
				away_score = CASE WHEN status = 'played' THEN ${count("away")} END
			WHERE league_id = ?1 AND week = ?2 AND ${did}`,
			key,
		],
		[`UPDATE publish_state SET published_version = published_version + 1, write_id = ?3 WHERE id = 1 AND ${did}`, key],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, reason, write_id)
			SELECT ?4, ?5, 'league_weeks', ?1 || '|' || CAST(?2 AS INTEGER), 'update', json_object('version', CAST(?6 AS INTEGER), 'scores', json(?7)),
				json_object('correction', ?8, 'version', CAST(?6 AS INTEGER) + 1, 'scores', json(?9),
					'published_version', (SELECT published_version FROM publish_state WHERE id = 1)), ?10, ?3
			WHERE ${did}`,
			[...key, p.at, p.by, p.seenVersion, JSON.stringify(p.before), p.requestId, JSON.stringify(p.after), p.reason],
		],
	];
}

/** Was this very request (its requestId) already carried out? For a phone that lost the answer. */
export const CORRECTION_DONE_SQL = `SELECT 1 AS done FROM change_log
	WHERE table_name = 'league_weeks' AND row_key = ?1 AND json_extract(after_json, '$.correction') = ?2`;

// ---------------------------------------------------------------------------
// Player names
// ---------------------------------------------------------------------------

/** A name as it is stored (spaces tidied), or null. No quotes or brackets: names are written into data files. */
export function cleanName(value) {
	if (typeof value !== "string") return null;
	const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
	return name.length <= 30 && /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .'-]*$/u.test(name) ? name : null;
}

/** Fix a player's name. n = { playerId, from, name, writeId, by, at }: only while it is still `from` and nobody else has `name`. */
export function renamePlayer(n) {
	const did = `EXISTS (SELECT 1 FROM change_log WHERE table_name = 'players' AND row_key = ?1 AND write_id = ?2)`;
	return [
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, write_id)
			SELECT ?5, ?6, 'players', ?1, 'update', json_object('name', name), json_object('name', ?4), ?2
			FROM players WHERE player_id = ?1 AND name = ?3 AND name <> ?4
				AND NOT EXISTS (SELECT 1 FROM players WHERE name = ?4)`,
			[n.playerId, n.writeId, n.from, n.name, n.at, n.by],
		],
		[`UPDATE players SET name = ?3 WHERE player_id = ?1 AND ${did}`, [n.playerId, n.writeId, n.name]],
		[`UPDATE publish_state SET published_version = published_version + 1, write_id = ?2 WHERE id = 1 AND ${did}`, [n.playerId, n.writeId]],
	];
}
