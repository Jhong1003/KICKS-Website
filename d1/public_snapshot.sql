-- Everything the public site is built from, read in ONE statement so it is a
-- single consistent snapshot (a SQLite statement reads one point in time).
-- Only approved weeks: goals and attendance of a week still open for managers
-- (drafts) never appear here, and match scores are only written at approval.
-- Run through the D1 REST API by the data workflow; tested in
-- tests/league-writes.test.mjs. json(...) keeps each table a real array
-- rather than a string inside the object.
SELECT json_object(
	'published_version', (SELECT published_version FROM publish_state WHERE id = 1),
	'teams', json((SELECT json_group_array(json_object(
			'league_id', league_id, 'team_id', team_id, 'name', name, 'color', color))
		FROM (SELECT * FROM teams ORDER BY sort_order))),
	'players', json((SELECT json_group_array(json_object(
			'player_id', player_id, 'name', name, 'status', status,
			'primary_position', primary_position, 'secondary_position', secondary_position,
			'joined_week', joined_week, 'sheet_team', sheet_team))
		FROM (SELECT * FROM players ORDER BY sort_order))),
	'matches', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'league_id', league_id, 'week', week, 'round', round,
			'home_team_id', home_team_id, 'away_team_id', away_team_id,
			'home_score', home_score, 'away_score', away_score))
		FROM (SELECT * FROM matches ORDER BY sort_order))),
	'attendance', json((SELECT json_group_array(json_object(
			'league_id', a.league_id, 'week', a.week, 'player_id', a.player_id, 'team_id', a.team_id,
			'games', a.games, 'goals', t.goals, 'assists', t.assists, 'own_goals', t.own_goals))
		FROM (SELECT a.* FROM attendance a JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
			WHERE w.approved_at IS NOT NULL ORDER BY a.sort_order) a
		LEFT JOIN weekly_totals t ON t.league_id = a.league_id AND t.week = a.week AND t.player_id = a.player_id)),
	'goal_events', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'scorer_player_id', scorer_player_id, 'assist_player_id', assist_player_id,
			'own_goal', own_goal, 'minute', minute, 'elapsed_s', elapsed_s))
		FROM (SELECT g.* FROM goal_events g JOIN matches m ON m.match_id = g.match_id
			JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
			WHERE w.approved_at IS NOT NULL AND g.voided_at IS NULL ORDER BY g.sort_order)))
) AS snapshot;
