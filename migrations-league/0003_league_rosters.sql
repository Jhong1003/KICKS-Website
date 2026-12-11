-- The teams as drawn for a league, before anyone has played. Week 1 has no
-- earlier week to take its squad from, so the admin page offers this list
-- (unmarked) and 확정 waits until everyone on it is marked present or absent.
-- From week 2 on, the previous week's attendance is the squad, as before.
CREATE TABLE IF NOT EXISTS league_rosters (
	league_id   TEXT NOT NULL REFERENCES leagues(league_id),
	player_id   TEXT NOT NULL REFERENCES players(player_id),
	team_id     TEXT NOT NULL,
	sort_order  INTEGER NOT NULL,
	PRIMARY KEY (league_id, player_id),
	FOREIGN KEY (league_id, team_id) REFERENCES teams(league_id, team_id)
);
