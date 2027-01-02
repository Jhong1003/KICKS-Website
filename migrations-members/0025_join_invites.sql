-- One-time join links (src/lib/members/invite.js): the president gives an accepted player a
-- link that makes them a member when they sign in with Google, without a name form and without
-- a second approval. One row per application, replaced by a new link and gone with the
-- application. Only the link's SHA-256 is stored: it can't be read back, here or in a backup.
-- No name, address or Google id: the name is read from the application when the link is used,
-- and which member it made is not written here. 0001-0024 unchanged.
CREATE TABLE IF NOT EXISTS join_invites (
	submission_id  TEXT PRIMARY KEY REFERENCES submissions(submission_id),
	-- What the president's screen showed: a write from an older screen changes nothing.
	invite_id      TEXT NOT NULL UNIQUE CHECK (length(invite_id) = 32 AND invite_id NOT GLOB '*[^0-9a-f]*'),
	token_hash     TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
	season         TEXT NOT NULL,
	-- The "accept" it was made for (selection_records): any other decision after it ends the link.
	record_id      INTEGER NOT NULL,
	-- 1 = a new player whose name was already a league player's when the link was made: that
	-- player's record is never linked by the name alone, the president looks first.
	look_first     INTEGER NOT NULL DEFAULT 0 CHECK (look_first IN (0, 1)),
	-- The application's latest correction then (answer_corrections, 0 = none): with a later one
	-- the name may be another, and look_first is decided again when the link is used.
	correction_id  INTEGER NOT NULL DEFAULT 0,
	created_at     TEXT NOT NULL,
	created_by     TEXT NOT NULL,
	expires_at     TEXT NOT NULL,
	used_at        TEXT
);
