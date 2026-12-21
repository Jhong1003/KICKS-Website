// Write rules for league records in the kicks-league D1 database
// (migrations-league/0001_league_core.sql). Each function returns the
// statements of ONE D1 batch as [sql, params] pairs; run them with
// runBatch(env.LEAGUE_DB, statements). A D1 batch is a single SQLite
// transaction: statements run in order and an error rolls all of them back.
//
// How a batch stays consistent:
// - The caller makes a fresh writeId for every batch it runs, retries
//   included (newWriteId()). Never reuse one: re-running a batch that already
//   succeeded with the same writeId would find its own rows again and bump
//   the version / log a second time.
// - The first statement changes rows only if the rules allow it (week still
//   open, goal not already there, value actually different ...) and stamps
//   the writeId on what it changed.
// - The version bump and the change_log row run only "WHERE a row carries
//   this writeId", so a resend, a no-op or a refused write leaves no trace.
// - Afterwards the caller reads the row back and classifies the outcome
//   (classifyGoal / classifyVoid / classifyApproval).
//
// Goals carry the phone's clientId, unchanged across resends (UNIQUE), so a
// goal is stored once however many times it is sent. A week is open for
// managers until the owner approves it at the draft_version they reviewed.
// Tested in tests/league-writes.test.mjs.

export function newWriteId() {
	return crypto.randomUUID();
}

export async function runBatch(db, statements) {
	return db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
}

// ?1 = match_id: true while that match's week is still open for managers.
const MATCH_WEEK_OPEN = `EXISTS (SELECT 1 FROM matches m JOIN league_weeks w
	ON w.league_id = m.league_id AND w.week = m.week
	WHERE m.match_id = ?1 AND w.approved_at IS NULL)`;

const bumpWeekOf = (matchSql) => `UPDATE league_weeks
	SET draft_version = draft_version + 1, write_id = ?W
	WHERE (league_id, week) = (${matchSql})`;

// The site shows an open week's match once it has ended (publishOpen in functions/api/league.js),
// so a change that may move what it shows raises published_version too, which the 5-minute
// watcher compares: only in the same batch, only where this write changed a row (`did`), and
// only where the change can reach the site (`shown`). An extra raise publishes nothing new.
const bumpPublished = (writeParam, did, shown) => `UPDATE publish_state
	SET published_version = published_version + 1, write_id = ${writeParam}
	WHERE id = 1 AND ${did} AND ${shown}`;

// ?1 = match_id: that match has ended (played or cancelled).
const MATCH_ENDED = `EXISTS (SELECT 1 FROM matches WHERE match_id = ?1 AND status <> 'scheduled')`;

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

/**
 * Add a goal. g = { clientId, writeId, matchId, forTeamId, minute,
 * scorerId (null = unknown), assistId, ownGoal, by, at }.
 */
export function addGoal(g) {
	const did = `EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?2 AND write_id = ?3)`;
	return [
		[
			`INSERT INTO goal_events (match_id, client_id, write_id, for_team_id, minute,
				scorer_player_id, assist_player_id, own_goal, sort_order, created_at, created_by, elapsed_s)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
				(SELECT COALESCE(MAX(sort_order), -1) + 1 FROM goal_events), ?9, ?10, ?11
			WHERE ${MATCH_WEEK_OPEN}
			ON CONFLICT (client_id) DO NOTHING`,
			[g.matchId, g.clientId, g.writeId, g.forTeamId, g.minute ?? null, g.scorerId ?? null,
				g.assistId ?? null, g.ownGoal ? 1 : 0, g.at, g.by, g.elapsedS ?? null],
		],
		[
			bumpWeekOf(`SELECT league_id, week FROM matches WHERE match_id = ?1`).replace("?W", "?3") + ` AND ${did}`,
			[g.matchId, g.clientId, g.writeId],
		],
		[bumpPublished("?3", did, MATCH_ENDED), [g.matchId, g.clientId, g.writeId]],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, after_json, write_id)
			SELECT ?4, ?5, 'goal_events', ?2, 'insert', json_object(
				'match_id', ?1, 'for_team_id', ?6, 'minute', ?7, 'scorer', ?8, 'assist', ?9, 'own_goal', ?10,
				'elapsed_s', ?11), ?3
			WHERE ${did}`,
			[g.matchId, g.clientId, g.writeId, g.at, g.by, g.forTeamId, g.minute ?? null, g.scorerId ?? null,
				g.assistId ?? null, g.ownGoal ? 1 : 0, g.elapsedS ?? null],
		],
	];
}

const GOAL_FIELDS = [
	["matchId", "match_id"], ["forTeamId", "for_team_id"], ["minute", "minute"], ["elapsedS", "elapsed_s"],
	["scorerId", "scorer_player_id"], ["assistId", "assist_player_id"],
];

/**
 * What happened to addGoal(g), from the goal_events row for g.clientId read
 * back after the batch (or null): saved | already_saved | conflict | week_closed.
 * already_saved also says whether the stored goal has since been voided.
 */
export function classifyGoal(row, g) {
	if (!row) return { status: "week_closed" };
	if (row.write_id === g.writeId) return { status: "saved", eventId: row.event_id };
	const same = GOAL_FIELDS.every(([k, col]) => (g[k] ?? null) === (row[col] ?? null))
		&& Number(row.own_goal) === (g.ownGoal ? 1 : 0);
	if (!same) return { status: "conflict", eventId: row.event_id };
	return { status: "already_saved", eventId: row.event_id, voided: row.voided_at != null };
}

/** Cancel a goal. v = { clientId, writeId, reason, by, at }. */
export function voidGoal(v) {
	const did = `EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?1 AND void_write_id = ?2)`;
	const weekOfGoal = `SELECT m.league_id, m.week FROM goal_events g JOIN matches m ON m.match_id = g.match_id WHERE g.client_id = ?1`;
	return [
		[
			`UPDATE goal_events SET voided_at = ?3, void_reason = ?4, void_write_id = ?2
			WHERE client_id = ?1 AND voided_at IS NULL
				AND EXISTS (SELECT 1 FROM matches m JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
					WHERE m.match_id = goal_events.match_id AND w.approved_at IS NULL)`,
			[v.clientId, v.writeId, v.at, v.reason ?? null],
		],
		[bumpWeekOf(weekOfGoal).replace("?W", "?2") + ` AND ${did}`, [v.clientId, v.writeId]],
		[bumpPublished("?2", did, `EXISTS (SELECT 1 FROM goal_events g JOIN matches m ON m.match_id = g.match_id
			WHERE g.client_id = ?1 AND m.status <> 'scheduled')`), [v.clientId, v.writeId]],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, reason, write_id)
			SELECT ?3, ?4, 'goal_events', ?1, 'void', ?5, ?2 WHERE ${did}`,
			[v.clientId, v.writeId, v.at, v.by, v.reason ?? null],
		],
	];
}

/** voided | already_voided | not_found (send the goal first) | week_closed. */
export function classifyVoid(row, v) {
	if (!row) return { status: "not_found" };
	if (row.void_write_id === v.writeId) return { status: "voided" };
	if (row.voided_at != null) return { status: "already_voided" };
	return { status: "week_closed" };
}

/**
 * Fix a goal in one step: the corrected goal is saved and the old one voided
 * together, or neither happens. r = addGoal's g plus { oldClientId, reason }.
 * The new goal goes in only while the old one is still live in the same match
 * and the week is open; the old one is voided only if the new one went in
 * with this writeId, so a resend, a closed week or an old goal voided
 * meanwhile leaves everything as it was.
 */
export function replaceGoal(r) {
	const did = `EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?2 AND write_id = ?3)`;
	const oldLive = `EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?12 AND match_id = ?1 AND voided_at IS NULL)`;
	const params = [r.matchId, r.clientId, r.writeId, r.forTeamId, r.minute ?? null, r.scorerId ?? null,
		r.assistId ?? null, r.ownGoal ? 1 : 0, r.at, r.by, r.elapsedS ?? null, r.oldClientId];
	return [
		[
			`INSERT INTO goal_events (match_id, client_id, write_id, for_team_id, minute,
				scorer_player_id, assist_player_id, own_goal, sort_order, created_at, created_by, elapsed_s)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
				(SELECT COALESCE(MAX(sort_order), -1) + 1 FROM goal_events), ?9, ?10, ?11
			WHERE ${MATCH_WEEK_OPEN} AND ${oldLive}
			ON CONFLICT (client_id) DO NOTHING`,
			params,
		],
		[
			`UPDATE goal_events SET voided_at = ?4, void_reason = ?5, void_write_id = ?3
			WHERE client_id = ?1 AND voided_at IS NULL
				AND EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?2 AND write_id = ?3)`,
			[r.oldClientId, r.clientId, r.writeId, r.at, r.reason ?? null],
		],
		[
			bumpWeekOf(`SELECT league_id, week FROM matches WHERE match_id = ?1`).replace("?W", "?3") + ` AND ${did}`,
			[r.matchId, r.clientId, r.writeId],
		],
		[bumpPublished("?3", did, MATCH_ENDED), [r.matchId, r.clientId, r.writeId]],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, after_json, reason, write_id)
			SELECT ?4, ?5, 'goal_events', ?2, 'insert', json_object(
				'match_id', ?1, 'for_team_id', ?6, 'minute', ?7, 'scorer', ?8, 'assist', ?9, 'own_goal', ?10,
				'elapsed_s', ?11, 'replaces', ?12), ?13, ?3
			WHERE ${did}`,
			[r.matchId, r.clientId, r.writeId, r.at, r.by, r.forTeamId, r.minute ?? null, r.scorerId ?? null,
				r.assistId ?? null, r.ownGoal ? 1 : 0, r.elapsedS ?? null, r.oldClientId, r.reason ?? null],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, reason, write_id)
			SELECT ?4, ?5, 'goal_events', ?1, 'void', ?6, ?3
			WHERE EXISTS (SELECT 1 FROM goal_events WHERE client_id = ?1 AND void_write_id = ?3)`,
			[r.oldClientId, r.clientId, r.writeId, r.at, r.by, r.reason ?? null],
		],
	];
}

/**
 * What happened to replaceGoal(r), from the new goal's row (or null) and the
 * old goal's row: saved | already_saved | conflict | old_gone (the old goal
 * was voided or isn't in this match) | not_found (old goal not sent yet) | week_closed.
 */
export function classifyReplace(newRow, oldRow, r) {
	if (newRow) return classifyGoal(newRow, r);
	if (!oldRow) return { status: "not_found" };
	if (oldRow.voided_at != null || oldRow.match_id !== r.matchId) return { status: "old_gone" };
	return { status: "week_closed" };
}

// ---------------------------------------------------------------------------
// Attendance and match status
// ---------------------------------------------------------------------------

/**
 * Set a player's games (and team) for a week. a = { league, week, playerId,
 * teamId, games, from, writeId, by, at }. `from` is what the phone saw before
 * the change ({ games, teamId }, or null for a player with no row yet): an
 * existing row changes only if it still holds that, so an old request sent
 * late never undoes a newer change. A same-value resend changes nothing.
 */
export function setAttendance(a) {
	const open = `EXISTS (SELECT 1 FROM league_weeks WHERE league_id = ?1 AND week = ?2 AND approved_at IS NULL)`;
	const did = `EXISTS (SELECT 1 FROM attendance WHERE league_id = ?1 AND week = ?2 AND player_id = ?3 AND write_id = ?6)`;
	const key = `${a.league}|${a.week}|${a.playerId}`;
	return [
		[
			// Logged before the change so the old values can be recorded; same
			// conditions as the update below, in the same transaction.
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, write_id)
			SELECT ?7, ?8, 'attendance', ?9, 'update',
				json_object('team_id', team_id, 'games', games), json_object('team_id', ?4, 'games', ?5), ?6
			FROM attendance WHERE league_id = ?1 AND week = ?2 AND player_id = ?3
				AND (games IS NOT ?5 OR team_id IS NOT ?4) AND games IS ?10 AND team_id IS ?11 AND ${open}`,
			[a.league, a.week, a.playerId, a.teamId, a.games, a.writeId, a.at, a.by, key, a.from?.games ?? null, a.from?.teamId ?? null],
		],
		[
			`INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM attendance), ?6
			WHERE ${open}
			ON CONFLICT (league_id, week, player_id) DO UPDATE
				SET team_id = excluded.team_id, games = excluded.games, write_id = excluded.write_id
				WHERE (attendance.games IS NOT excluded.games OR attendance.team_id IS NOT excluded.team_id)
					AND attendance.games IS ?10 AND attendance.team_id IS ?11`,
			[a.league, a.week, a.playerId, a.teamId, a.games, a.writeId, a.at, a.by, key, a.from?.games ?? null, a.from?.teamId ?? null],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, after_json, write_id)
			SELECT ?7, ?8, 'attendance', ?9, 'insert', json_object('team_id', ?4, 'games', ?5), ?6
			WHERE ${did} AND NOT EXISTS (SELECT 1 FROM change_log WHERE write_id = ?6)`,
			[a.league, a.week, a.playerId, a.teamId, a.games, a.writeId, a.at, a.by, key],
		],
		[
			`UPDATE league_weeks SET draft_version = draft_version + 1, write_id = ?6
			WHERE league_id = ?1 AND week = ?2 AND ${did}`,
			[a.league, a.week, a.playerId, a.teamId, a.games, a.writeId],
		],
		[
			bumpPublished("?6", did, `EXISTS (SELECT 1 FROM matches WHERE league_id = ?1 AND week = ?2 AND status <> 'scheduled')`),
			[a.league, a.week, a.playerId, a.teamId, a.games, a.writeId],
		],
	];
}

/**
 * Mark a match played / cancelled / scheduled. s = { matchId, status, from,
 * writeId, by, at }: the match changes only if it is still at `from` (the
 * status the phone saw), so an old request sent late never undoes a newer one.
 */
export function setMatchStatus(s) {
	const did = `EXISTS (SELECT 1 FROM matches WHERE match_id = ?1 AND write_id = ?3)`;
	return [
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, before_json, after_json, write_id)
			SELECT ?4, ?5, 'matches', ?1, 'update', json_object('status', status), json_object('status', ?2), ?3
			FROM matches WHERE match_id = ?1 AND status IS NOT ?2 AND status IS ?6 AND ${MATCH_WEEK_OPEN}`,
			[s.matchId, s.status, s.writeId, s.at, s.by, s.from],
		],
		[
			`UPDATE matches SET status = ?2, write_id = ?3
			WHERE match_id = ?1 AND status IS NOT ?2 AND status IS ?4 AND ${MATCH_WEEK_OPEN}`,
			[s.matchId, s.status, s.writeId, s.from],
		],
		[bumpWeekOf(`SELECT league_id, week FROM matches WHERE match_id = ?1`).replace("?W", "?3") + ` AND ${did}`,
			[s.matchId, s.status, s.writeId]],
		[bumpPublished("?3", did, "1"), [s.matchId, s.status, s.writeId]],
	];
}

// ---------------------------------------------------------------------------
// Owner approval
// ---------------------------------------------------------------------------

/**
 * Close a week and publish it, if it is still at the draft_version the owner
 * reviewed (p.seenVersion) and nothing blocks it: no live goal with an
 * unknown scorer, no match still 'scheduled', attendance entered, and every
 * (non-inactive) player of the previous attended week (in week 1: of the
 * league's drawn roster, league_rosters) marked present or absent this week. Played matches get their score
 * from their live goals; cancelled matches keep no score. Bumps
 * published_version. p = { league, week, seenVersion, writeId, by, at }.
 */
export function approveWeek(p) {
	const did = `EXISTS (SELECT 1 FROM league_weeks WHERE league_id = ?1 AND week = ?2 AND write_id = ?4)`;
	const goals = (side) => `(SELECT COUNT(*) FROM goal_events g WHERE g.match_id = matches.match_id
		AND g.voided_at IS NULL AND g.for_team_id = matches.${side}_team_id)`;
	return [
		[
			`UPDATE league_weeks SET approved_at = ?5, approved_by = ?6, approved_version = draft_version, write_id = ?4
			WHERE league_id = ?1 AND week = ?2 AND draft_version = ?3 AND approved_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM goal_events g JOIN matches m ON m.match_id = g.match_id
					WHERE m.league_id = ?1 AND m.week = ?2 AND g.voided_at IS NULL AND g.scorer_player_id IS NULL)
				AND NOT EXISTS (SELECT 1 FROM matches WHERE league_id = ?1 AND week = ?2 AND status = 'scheduled')
				AND EXISTS (SELECT 1 FROM attendance WHERE league_id = ?1 AND week = ?2)
				AND NOT EXISTS (SELECT 1 FROM (
						SELECT a.player_id FROM attendance a
						WHERE a.league_id = ?1 AND a.week = (SELECT MAX(week) FROM attendance WHERE league_id = ?1 AND week < ?2)
						UNION ALL
						SELECT r.player_id FROM league_rosters r
						WHERE r.league_id = ?1 AND NOT EXISTS (SELECT 1 FROM attendance WHERE league_id = ?1 AND week < ?2)
					) squad JOIN players pl ON pl.player_id = squad.player_id
					WHERE pl.status <> 'inactive'
						AND NOT EXISTS (SELECT 1 FROM attendance b WHERE b.league_id = ?1 AND b.week = ?2 AND b.player_id = squad.player_id))`,
			[p.league, p.week, p.seenVersion, p.writeId, p.at, p.by],
		],
		[
			`UPDATE matches SET home_score = ${goals("home")}, away_score = ${goals("away")}
			WHERE league_id = ?1 AND week = ?2 AND status = 'played' AND ${did}`,
			[p.league, p.week, p.seenVersion, p.writeId],
		],
		[
			`UPDATE matches SET home_score = NULL, away_score = NULL
			WHERE league_id = ?1 AND week = ?2 AND status = 'cancelled' AND ${did}`,
			[p.league, p.week, p.seenVersion, p.writeId],
		],
		[
			`UPDATE publish_state SET published_version = published_version + 1, write_id = ?4 WHERE id = 1 AND ${did}`,
			[p.league, p.week, p.seenVersion, p.writeId],
		],
		[
			`INSERT INTO change_log (changed_at, account_id, table_name, row_key, action, after_json, write_id)
			SELECT ?5, ?6, 'league_weeks', ?1 || '|' || ?2, 'update',
				json_object('approved_version', ?3, 'published_version', (SELECT published_version FROM publish_state WHERE id = 1)), ?4
			WHERE ${did}`,
			[p.league, p.week, p.seenVersion, p.writeId, p.at, p.by],
		],
	];
}

/** approved | already_approved | stale (409: show the new summary) | blocked. */
export function classifyApproval(week, p) {
	if (!week) return { status: "not_found" };
	if (week.write_id === p.writeId && week.approved_at) return { status: "approved" };
	if (week.approved_at) return { status: "already_approved" };
	if (week.draft_version !== p.seenVersion) return { status: "stale", draftVersion: week.draft_version };
	return { status: "blocked" }; // unknown scorer, a match still scheduled, or attendance not all marked
}
