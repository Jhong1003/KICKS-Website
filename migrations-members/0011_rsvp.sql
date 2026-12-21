-- My KICKS: a member's answer to "are you coming this week?" for one league week. Kept apart
-- from the league's real attendance (kicks-league), which the match staff enter on the day:
-- an answer here is a plan, never a record. Rules: functions/api/my.js. 0001-0010 unchanged.
CREATE TABLE IF NOT EXISTS rsvp (
	member_id   TEXT NOT NULL REFERENCES members(member_id),
	league_id   TEXT NOT NULL CHECK (league_id GLOB '[A-Z][A-Z][0-9][0-9]-L[0-9]*' AND length(league_id) BETWEEN 7 AND 9),
	week        INTEGER NOT NULL CHECK (week BETWEEN 1 AND 30),
	answer      TEXT NOT NULL CHECK (answer IN ('yes', 'no')),
	answered_at TEXT NOT NULL,
	PRIMARY KEY (member_id, league_id, week)
);
CREATE INDEX IF NOT EXISTS rsvp_week ON rsvp(league_id, week);

-- Purging a member removes their answers too.
CREATE TRIGGER IF NOT EXISTS members_purge_rsvp AFTER UPDATE OF purged_at ON members
WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
BEGIN
	DELETE FROM rsvp WHERE member_id = OLD.member_id;
END;
