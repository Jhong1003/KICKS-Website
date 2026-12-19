-- Ordinary members (My KICKS): which league player a member is, and asking to join.
-- A person signs in with their own Google account, types their name, and waits; the
-- president approves the request, and only then are there a member, an address, a Google
-- link, an active semester and (when known) a player link. Rules: src/lib/members/join.js.
-- 0001-0009 are unchanged; this file only adds tables and one trigger.

-- A member's league player (players.player_id in the league database, e.g. P001: another
-- database, so no foreign key). Kept across semesters. At most one live link per member
-- and per player. Taken back = kept as history; gone when the member is purged.
CREATE TABLE IF NOT EXISTS member_players (
	link_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id    TEXT NOT NULL REFERENCES members(member_id),
	player_id    TEXT NOT NULL CHECK (player_id GLOB 'P[0-9]*' AND substr(player_id, 2) NOT GLOB '*[^0-9]*' AND length(player_id) BETWEEN 4 AND 8),
	linked_at    TEXT NOT NULL,
	linked_by    TEXT NOT NULL,
	unlinked_at  TEXT,
	unlinked_by  TEXT,
	write_id     TEXT NOT NULL,
	CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS member_players_member ON member_players(member_id) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS member_players_player ON member_players(player_id) WHERE unlinked_at IS NULL;

-- The minutes between a first Google sign-in and typing a name: not a session, opens
-- nothing but the name form, used once. Only the token's SHA-256 is stored.
CREATE TABLE IF NOT EXISTS join_tickets (
	ticket_hash  TEXT PRIMARY KEY CHECK (length(ticket_hash) = 64 AND ticket_hash NOT GLOB '*[^0-9a-f]*'),
	sub          TEXT NOT NULL UNIQUE CHECK (length(sub) BETWEEN 1 AND 255),
	email        TEXT NOT NULL CHECK (email = lower(trim(email)) AND email LIKE '%_@_%'),
	expires_at   TEXT NOT NULL
);

-- Requests waiting for the president: one per Google account. The row holds a name, an
-- address and Google's account id, so it is deleted when approved, refused or expired.
CREATE TABLE IF NOT EXISTS join_requests (
	request_id    TEXT PRIMARY KEY CHECK (length(request_id) = 32 AND request_id NOT GLOB '*[^0-9a-f]*'),
	sub           TEXT NOT NULL UNIQUE CHECK (length(sub) BETWEEN 1 AND 255),
	email         TEXT NOT NULL CHECK (email = lower(trim(email)) AND email LIKE '%_@_%'),
	name          TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 50),
	requested_at  TEXT NOT NULL
);

-- Purging a member also removes their player links (history included: the player id leads
-- to a public name) and anything still waiting under their Google account or address.
-- purgeMember marks the member first, so their address rows are still there to look at.
CREATE TRIGGER IF NOT EXISTS members_purge_links AFTER UPDATE OF purged_at ON members
WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
BEGIN
	DELETE FROM member_players WHERE member_id = OLD.member_id;
	DELETE FROM join_tickets WHERE sub IN (SELECT sub FROM login_identities WHERE member_id = OLD.member_id)
		OR email IN (SELECT email FROM member_emails WHERE member_id = OLD.member_id);
	DELETE FROM join_requests WHERE sub IN (SELECT sub FROM login_identities WHERE member_id = OLD.member_id)
		OR email IN (SELECT email FROM member_emails WHERE member_id = OLD.member_id);
END;
