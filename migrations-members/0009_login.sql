-- Signing in with Google (own sign-in, step 1). src/lib/members/login.js builds every
-- write; the HTTP side is functions/api/auth.js. It runs alongside Cloudflare Access:
-- nothing reads these tables to decide anything yet except /api/auth/me.
--
-- A Google account is linked once, by its verified e-mail address, to the live
-- member_emails row with that address; from then on it is found by Google's account
-- id (`sub`), which does not change when the person renames their address. The link
-- counts only while that address row is live and the member is not purged, so removing
-- an address or purging a member ends sign-in at once. No e-mail address is stored here.

CREATE TABLE IF NOT EXISTS login_identities (
	sub        TEXT PRIMARY KEY CHECK (length(sub) BETWEEN 1 AND 255),
	email_id   INTEGER NOT NULL UNIQUE,               -- member_emails.email_id (no FK: a purge deletes that row, see below)
	member_id  TEXT NOT NULL REFERENCES members(member_id),
	linked_at  TEXT NOT NULL,
	write_id   TEXT NOT NULL
);

-- One row per signed-in browser. Only the SHA-256 of the cookie's random value is kept,
-- so a copy of the database can't be used to sign in. ended_at = signed out.
CREATE TABLE IF NOT EXISTS login_sessions (
	session_hash  TEXT PRIMARY KEY CHECK (length(session_hash) = 64 AND session_hash NOT GLOB '*[^0-9a-f]*'),
	sub           TEXT NOT NULL REFERENCES login_identities(sub),
	created_at    TEXT NOT NULL,
	expires_at    TEXT NOT NULL,
	ended_at      TEXT
);
CREATE INDEX IF NOT EXISTS login_sessions_sub ON login_sessions(sub);

-- Removing an address ends every session that came through it at once (a later re-link
-- of the same Google account never brings an old cookie back).
CREATE TRIGGER IF NOT EXISTS login_ends_on_removal AFTER UPDATE OF removed_at ON member_emails
WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL
BEGIN
	UPDATE login_sessions SET ended_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
	WHERE ended_at IS NULL AND sub IN (SELECT sub FROM login_identities WHERE email_id = OLD.email_id);
END;

-- A purge (or a restore re-applying one) deletes the member's address rows: the Google
-- link and its sessions go with them, so no Google account id outlives the person.
CREATE TRIGGER IF NOT EXISTS login_follows_email AFTER DELETE ON member_emails
BEGIN
	DELETE FROM login_sessions WHERE sub IN (SELECT sub FROM login_identities WHERE email_id = OLD.email_id);
	DELETE FROM login_identities WHERE email_id = OLD.email_id;
END;
