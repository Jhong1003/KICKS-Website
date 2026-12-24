-- My KICKS 내 캐릭터: the parts a member picked for their own drawn character, one row per member.
-- Only part codes (src/lib/character/parts.js), never a picture or a photo. Only the member sees
-- it, on /my/; nothing here reaches the public site. Which codes exist is checked by the server,
-- so a new part needs no migration. Rules: src/lib/my-character.js. 0001-0019 unchanged.
CREATE TABLE IF NOT EXISTS member_characters (
	member_id  TEXT NOT NULL PRIMARY KEY REFERENCES members(member_id),
	face       TEXT NOT NULL CHECK (length(face) BETWEEN 1 AND 16 AND face NOT GLOB '*[^a-z0-9-]*'),
	skin       TEXT NOT NULL CHECK (length(skin) BETWEEN 1 AND 16 AND skin NOT GLOB '*[^a-z0-9-]*'),
	hair       TEXT NOT NULL CHECK (length(hair) BETWEEN 1 AND 16 AND hair NOT GLOB '*[^a-z0-9-]*'),
	eye        TEXT NOT NULL CHECK (length(eye) BETWEEN 1 AND 16 AND eye NOT GLOB '*[^a-z0-9-]*'),
	brow       TEXT NOT NULL CHECK (length(brow) BETWEEN 1 AND 16 AND brow NOT GLOB '*[^a-z0-9-]*'),
	glasses    TEXT NOT NULL CHECK (length(glasses) BETWEEN 1 AND 16 AND glasses NOT GLOB '*[^a-z0-9-]*'),
	updated_at TEXT NOT NULL
);

-- Purging a member removes their character too.
CREATE TRIGGER IF NOT EXISTS members_purge_character AFTER UPDATE OF purged_at ON members
WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
BEGIN
	DELETE FROM member_characters WHERE member_id = OLD.member_id;
END;
