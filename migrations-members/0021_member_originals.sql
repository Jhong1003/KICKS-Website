-- My KICKS 내 캐릭터: a member who also has a hand-drawn original (src/lib/character/originals.js).
-- One row per such member, put in by hand with SQL: the site can change what is worn on it and whether
-- it is the one shown, never add a row, so nobody else can have or save one. Codes only, never a
-- picture. Only the member sees it, on /my/. Which codes exist is checked by the server.
-- shown: 1 = the original, 0 = the parts in member_characters, which stay either way. 0001-0020 unchanged.
CREATE TABLE IF NOT EXISTS member_originals (
	member_id  TEXT NOT NULL PRIMARY KEY REFERENCES members(member_id),
	drawing    TEXT NOT NULL CHECK (length(drawing) BETWEEN 1 AND 16 AND drawing NOT GLOB '*[^a-z0-9-]*'),
	shown      INTEGER NOT NULL DEFAULT 1 CHECK (shown IN (0, 1)),
	kit        TEXT NOT NULL DEFAULT 'white' CHECK (length(kit) BETWEEN 1 AND 16 AND kit NOT GLOB '*[^a-z0-9-]*'),
	band       INTEGER NOT NULL DEFAULT 1 CHECK (band IN (0, 1)),
	updated_at TEXT NOT NULL
);

-- Purging a member removes it too.
CREATE TRIGGER IF NOT EXISTS members_purge_original AFTER UPDATE OF purged_at ON members
WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
BEGIN
	DELETE FROM member_originals WHERE member_id = OLD.member_id;
END;
