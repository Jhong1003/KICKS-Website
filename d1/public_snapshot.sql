-- Everything the public site is built from, read in ONE statement so it is a
-- single consistent snapshot (a SQLite statement reads one point in time).
-- The tables below hold approved weeks only (match scores are written at approval).
-- 'open' holds the raw rows of weeks not approved yet, never served as they are:
-- GET /api/league/public passes the snapshot through publishOpen (functions/api/league.js),
-- which publishes a match of an open week once it has ended and nothing 확정 would refuse
-- holds it back, marks it provisional and drops the rest of 'open'. Read straight from the
-- database (d1/build_from_d1.py with wrangler), 'open' is ignored: approved weeks only.
-- A new league's drawn teams (league_rosters) stand in as week 1 rows with 0 games
-- until its first week is approved, as they were typed on the Sheet, so the site can
-- show the teams before kickoff. A player marked 'new' counts as 'active' from their
-- first approved week, present or absent: a drawn player who stayed away still counts in
-- the team's participation rate. Served by GET /api/league/public (functions/api/league.js
-- holds the same text); tested in tests/league-writes.test.mjs. json(...) keeps each
-- table a real array rather than a string inside the object.
SELECT json_object(
	'published_version', (SELECT published_version FROM publish_state WHERE id = 1),
	'teams', json((SELECT json_group_array(json_object(
			'league_id', league_id, 'team_id', team_id, 'name', name, 'color', color))
		FROM (SELECT * FROM teams ORDER BY sort_order))),
	'players', json((SELECT json_group_array(json_object(
			'player_id', player_id, 'name', name,
			'status', CASE WHEN status = 'new' AND EXISTS (SELECT 1 FROM attendance a
				JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE a.player_id = p.player_id AND w.approved_at IS NOT NULL) THEN 'active' ELSE status END,
			'primary_position', primary_position, 'secondary_position', secondary_position,
			'joined_week', joined_week, 'sheet_team', sheet_team))
		FROM (SELECT * FROM players ORDER BY sort_order) p)),
	'matches', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'league_id', league_id, 'week', week, 'round', round,
			'home_team_id', home_team_id, 'away_team_id', away_team_id,
			'home_score', CASE WHEN approved THEN home_score END, 'away_score', CASE WHEN approved THEN away_score END,
			'cancelled', CASE WHEN approved AND status = 'cancelled' THEN 1 ELSE 0 END))
		FROM (SELECT m.*, EXISTS (SELECT 1 FROM league_weeks w WHERE w.league_id = m.league_id AND w.week = m.week
				AND w.approved_at IS NOT NULL) AS approved
			FROM matches m ORDER BY m.sort_order))),
	'attendance', json((SELECT json_group_array(json_object(
			'league_id', a.league_id, 'week', a.week, 'player_id', a.player_id, 'team_id', a.team_id,
			'games', a.games, 'goals', t.goals, 'assists', t.assists, 'own_goals', t.own_goals))
		FROM (SELECT a.league_id, a.week, a.player_id, a.team_id, a.games, 0 AS drawn, a.sort_order
				FROM attendance a JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE w.approved_at IS NOT NULL
			UNION ALL
			SELECT r.league_id, 1, r.player_id, r.team_id, 0, 1, r.sort_order
				FROM league_rosters r
				WHERE NOT EXISTS (SELECT 1 FROM league_weeks w WHERE w.league_id = r.league_id AND w.approved_at IS NOT NULL)
			ORDER BY drawn, sort_order) a
		LEFT JOIN weekly_totals t ON a.drawn = 0 AND t.league_id = a.league_id AND t.week = a.week AND t.player_id = a.player_id)),
	'goal_events', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'scorer_player_id', scorer_player_id, 'assist_player_id', assist_player_id,
			'own_goal', own_goal, 'minute', minute, 'elapsed_s', elapsed_s))
		FROM (SELECT g.* FROM goal_events g JOIN matches m ON m.match_id = g.match_id
			JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
			WHERE w.approved_at IS NOT NULL AND g.voided_at IS NULL ORDER BY g.sort_order))),
	'open', json_object(
		'matches', json((SELECT json_group_array(json_object(
				'match_id', match_id, 'league_id', league_id, 'week', week,
				'home_team_id', home_team_id, 'away_team_id', away_team_id, 'status', status))
			FROM (SELECT m.* FROM matches m JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
				WHERE w.approved_at IS NULL ORDER BY m.sort_order))),
		'goals', json((SELECT json_group_array(json_object(
				'client_id', client_id, 'match_id', match_id, 'for_team_id', for_team_id,
				'minute', minute, 'elapsed_s', elapsed_s, 'scorer_player_id', scorer_player_id,
				'assist_player_id', assist_player_id, 'own_goal', own_goal))
			FROM (SELECT g.* FROM goal_events g JOIN matches m ON m.match_id = g.match_id
				JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
				WHERE w.approved_at IS NULL AND g.voided_at IS NULL ORDER BY g.sort_order))),
		'attendance', json((SELECT json_group_array(json_object(
				'league_id', league_id, 'week', week, 'player_id', player_id, 'team_id', team_id, 'games', games))
			FROM (SELECT a.* FROM attendance a JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE w.approved_at IS NULL ORDER BY a.sort_order))))
) AS snapshot;
