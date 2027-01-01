-- The returning player form gets a switch of its own. Until now 'player' opened and closed
-- both player forms; from here it is the new player form's, and 'returning_player' the
-- returning one's (src/lib/application/windows.js). Nothing else changes: applications from
-- both forms stay on the one 'player' selection track.
--
-- SQLite can't change a CHECK, so the table is made again with the rows as they were.
-- Nothing references recruitment_windows, and it has no triggers or indexes of its own.
--
-- The new switch is never open after this: a semester whose player window was closed gets it
-- closed, any other gets it 'scheduled' (not open yet). Opening it is the president's, on the
-- recruiting screen.
CREATE TABLE recruitment_windows_0024 (
	season  TEXT NOT NULL REFERENCES recruitment_settings(season),
	track   TEXT NOT NULL CHECK (track IN ('player', 'returning_player', 'pr', 'club', 'match')),
	status  TEXT NOT NULL CHECK (status IN ('scheduled', 'open', 'closed')),
	PRIMARY KEY (season, track)
);
INSERT INTO recruitment_windows_0024 (season, track, status)
	SELECT season, track, status FROM recruitment_windows;
INSERT INTO recruitment_windows_0024 (season, track, status)
	SELECT s.season, 'returning_player',
		CASE (SELECT w.status FROM recruitment_windows w WHERE w.season = s.season AND w.track = 'player') WHEN 'closed' THEN 'closed' ELSE 'scheduled' END
	FROM recruitment_settings s;
DROP TABLE recruitment_windows;
ALTER TABLE recruitment_windows_0024 RENAME TO recruitment_windows;
