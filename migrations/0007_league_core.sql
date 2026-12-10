-- KICKS league data in D1 (SQL step 1 of the move off the Google Sheet).
--
-- Mirrors the Sheet's tabs (matches, player_stats, players, goal_events,
-- teams) plus the hand-edited JSON that belongs with them (schedule.json,
-- team-info.json, transfers.json, awards.json), so the site's numbers can be
-- rebuilt from here and checked against the Sheet (d1/roundtrip_check.py).
-- Nothing reads these tables yet; the Sheet stays the source until the
-- admin pages are built.
--
-- Records are never overwritten in place by the admin pages: a correction
-- voids the old row (voided_at / void_reason) and adds a new one, and every
-- change is written to change_log (who, when, what, why, before/after).
-- sort_order keeps each Sheet tab's row order, which some outputs follow.

CREATE TABLE IF NOT EXISTS seasons (
	season_id   TEXT PRIMARY KEY,               -- 'FA26', 'SP27'
	name        TEXT,                           -- 'Fall 2026'
	sort_order  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leagues (
	league_id   TEXT PRIMARY KEY,               -- 'FA26-L1'
	season_id   TEXT NOT NULL REFERENCES seasons(season_id),
	number      INTEGER NOT NULL,               -- 1 = League 1
	sort_order  INTEGER NOT NULL                -- oldest first (order on the teams tab)
);

CREATE TABLE IF NOT EXISTS teams (
	league_id   TEXT NOT NULL REFERENCES leagues(league_id),
	team_id     TEXT NOT NULL,                  -- 'T1' (unique within a league only)
	name        TEXT NOT NULL,
	color       TEXT,                           -- '#rrggbb'
	captain_player_id TEXT REFERENCES players(player_id),
	motto       TEXT,
	motto_en    TEXT,
	photo       TEXT,
	reel        TEXT,                           -- team intro Instagram reel
	sort_order  INTEGER NOT NULL,
	PRIMARY KEY (league_id, team_id),
	UNIQUE (league_id, name)
);

CREATE TABLE IF NOT EXISTS players (
	player_id   TEXT PRIMARY KEY,               -- 'P001', never reused
	name        TEXT NOT NULL UNIQUE,
	status      TEXT NOT NULL CHECK (status IN ('active', 'new', 'inactive')),
	primary_position   TEXT CHECK (primary_position IN ('GK', 'DF', 'MF', 'FW')),
	secondary_position TEXT CHECK (secondary_position IN ('GK', 'DF', 'MF', 'FW')),
	joined_week INTEGER,                        -- week joined within their first league
	sheet_team  TEXT,                           -- the players tab's own `team` column, kept as typed
	sort_order  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
	match_id    TEXT PRIMARY KEY,               -- 'FA26-L2-W01-M01'
	league_id   TEXT NOT NULL REFERENCES leagues(league_id),
	week        INTEGER NOT NULL,
	round       INTEGER,
	home_team_id TEXT,                          -- NULL = not decided yet (TBD)
	away_team_id TEXT,
	home_score  INTEGER,                        -- NULL = not played yet
	away_score  INTEGER,
	sort_order  INTEGER NOT NULL,
	CHECK ((home_score IS NULL) = (away_score IS NULL)),
	FOREIGN KEY (league_id, home_team_id) REFERENCES teams(league_id, team_id),
	FOREIGN KEY (league_id, away_team_id) REFERENCES teams(league_id, team_id)
);
CREATE INDEX IF NOT EXISTS matches_by_week ON matches (league_id, week);

-- One row per goal (FA26-L2 onward). FA26-L1 was recorded as weekly totals
-- only, which live in weekly_totals; nothing is made up per match for it.
CREATE TABLE IF NOT EXISTS goal_events (
	event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	match_id    TEXT NOT NULL REFERENCES matches(match_id),
	minute      INTEGER,                        -- elapsed minute, NULL = not recorded
	scorer_player_id TEXT NOT NULL REFERENCES players(player_id),
	assist_player_id TEXT REFERENCES players(player_id),
	own_goal    INTEGER NOT NULL DEFAULT 0 CHECK (own_goal IN (0, 1)),
	sort_order  INTEGER NOT NULL,
	voided_at   TEXT,                           -- set when corrected; the fix is a new row
	void_reason TEXT,
	replaced_by INTEGER REFERENCES goal_events(event_id)
);
CREATE INDEX IF NOT EXISTS goal_events_by_match ON goal_events (match_id);

-- Who played which week for which team, and how many games (6 = full week).
-- The player_stats tab's `games` and `team`.
CREATE TABLE IF NOT EXISTS attendance (
	league_id   TEXT NOT NULL REFERENCES leagues(league_id),
	week        INTEGER NOT NULL,
	player_id   TEXT NOT NULL REFERENCES players(player_id),
	team_id     TEXT NOT NULL,
	games       INTEGER NOT NULL CHECK (games >= 0),
	sort_order  INTEGER NOT NULL,
	PRIMARY KEY (league_id, week, player_id),
	FOREIGN KEY (league_id, team_id) REFERENCES teams(league_id, team_id)
);

-- Goals / assists / own goals typed as weekly totals on the player_stats tab
-- (all of FA26-L1). Blank stays NULL, as on the Sheet. Weeks that have
-- goal_events are recomputed from those instead.
CREATE TABLE IF NOT EXISTS weekly_totals (
	league_id   TEXT NOT NULL,
	week        INTEGER NOT NULL,
	player_id   TEXT NOT NULL,
	goals       INTEGER,
	assists     INTEGER,
	own_goals   INTEGER,
	PRIMARY KEY (league_id, week, player_id),
	FOREIGN KEY (league_id, week, player_id) REFERENCES attendance(league_id, week, player_id)
);

-- Approved mid-league team moves (transfers.json).
CREATE TABLE IF NOT EXISTS squad_moves (
	league_id   TEXT NOT NULL REFERENCES leagues(league_id),
	player_id   TEXT NOT NULL REFERENCES players(player_id),
	week        INTEGER NOT NULL,               -- first week for the new team
	to_team_id  TEXT NOT NULL,
	sort_order  INTEGER NOT NULL,
	PRIMARY KEY (league_id, player_id, week)
);

-- Season calendar (schedule.json). The common fields are columns; the rest
-- of an entry (popup agenda, menu, image, chips ...) is kept as JSON.
CREATE TABLE IF NOT EXISTS schedule_events (
	event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	date        TEXT,                           -- 'YYYY-MM-DD', NULL = no date yet
	tbd         INTEGER NOT NULL DEFAULT 0,
	type        TEXT NOT NULL CHECK (type IN ('league', 'event', 'friendly', 'ceremony')),
	league_id   TEXT REFERENCES leagues(league_id),
	week        INTEGER,
	title       TEXT,
	title_ko    TEXT,
	time        TEXT,
	time_ko     TEXT,
	location    TEXT,
	note        TEXT,
	note_ko     TEXT,
	extra_json  TEXT,
	sort_order  INTEGER NOT NULL
);

-- Board-chosen awards (awards.json). scope = a league id or a season id.
CREATE TABLE IF NOT EXISTS awards (
	award_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
	scope       TEXT NOT NULL,
	award       TEXT NOT NULL,                  -- key in src/lib/awards.ts
	photo       TEXT,
	sort_order  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS award_winners (
	award_row_id INTEGER NOT NULL REFERENCES awards(award_row_id),
	player_id   TEXT NOT NULL REFERENCES players(player_id),
	sort_order  INTEGER NOT NULL,
	PRIMARY KEY (award_row_id, player_id)
);

-- Data problems found and how they were fixed (the Sheet's issues tab).
CREATE TABLE IF NOT EXISTS issues (
	issue_id    TEXT PRIMARY KEY,               -- 'I001'
	found_on    TEXT,
	league_id   TEXT,
	week        INTEGER,
	description TEXT NOT NULL,
	impact      TEXT,
	fix         TEXT,
	status      TEXT,
	notes       TEXT
);

-- Admin page accounts: the owner and the managers. Sign-in secrets are not
-- stored here (they're set up with the admin pages).
CREATE TABLE IF NOT EXISTS accounts (
	account_id  TEXT PRIMARY KEY,
	name        TEXT NOT NULL,
	role        TEXT NOT NULL CHECK (role IN ('owner', 'manager')),
	created_at  TEXT NOT NULL,
	disabled_at TEXT
);

-- Every change made from the admin pages: who, when, what, why.
CREATE TABLE IF NOT EXISTS change_log (
	change_id   INTEGER PRIMARY KEY AUTOINCREMENT,
	changed_at  TEXT NOT NULL,
	account_id  TEXT REFERENCES accounts(account_id),
	table_name  TEXT NOT NULL,
	row_key     TEXT NOT NULL,
	action      TEXT NOT NULL CHECK (action IN ('insert', 'update', 'void')),
	before_json TEXT,
	after_json  TEXT,
	reason      TEXT
);
CREATE INDEX IF NOT EXISTS change_log_by_row ON change_log (table_name, row_key);
