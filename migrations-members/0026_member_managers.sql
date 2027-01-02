-- My KICKS 내 캐릭터: the manager character of someone on the staff (src/lib/character/manager.js), one row per
-- member, beside their player character (member_characters) and a hand-drawn original (member_originals), which stay
-- as they are. Codes only, never a picture. Which codes exist, and who may make one, is checked by the server.
-- shown: 1 = this is the one shown, 0 = one of the others was saved later. 0001-0025 unchanged.
CREATE TABLE IF NOT EXISTS member_managers (
	member_id  TEXT NOT NULL PRIMARY KEY REFERENCES members(member_id),
	face       TEXT NOT NULL CHECK (length(face) BETWEEN 1 AND 16 AND face NOT GLOB '*[^a-z0-9-]*'),
	hair       TEXT NOT NULL CHECK (length(hair) BETWEEN 1 AND 16 AND hair NOT GLOB '*[^a-z0-9-]*'),
	eye        TEXT NOT NULL CHECK (length(eye) BETWEEN 1 AND 16 AND eye NOT GLOB '*[^a-z0-9-]*'),
	brow       TEXT NOT NULL CHECK (length(brow) BETWEEN 1 AND 16 AND brow NOT GLOB '*[^a-z0-9-]*'),
	mouth      TEXT NOT NULL CHECK (length(mouth) BETWEEN 1 AND 16 AND mouth NOT GLOB '*[^a-z0-9-]*'),
	headband   TEXT NOT NULL CHECK (length(headband) BETWEEN 1 AND 16 AND headband NOT GLOB '*[^a-z0-9-]*'),
	shirt      TEXT NOT NULL CHECK (length(shirt) BETWEEN 1 AND 16 AND shirt NOT GLOB '*[^a-z0-9-]*'),
	shown      INTEGER NOT NULL DEFAULT 1 CHECK (shown IN (0, 1)),
	updated_at TEXT NOT NULL
);

-- Purging a member removes it too.
CREATE TRIGGER IF NOT EXISTS members_purge_manager AFTER UPDATE OF purged_at ON members
WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
BEGIN
	DELETE FROM member_managers WHERE member_id = OLD.member_id;
END;
