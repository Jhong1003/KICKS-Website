-- The first president and recovery (stage 2 of staff operations). src/lib/members/
-- recovery.js builds every write; the HTTP side is functions/api/members-recovery.js,
-- behind its own Cloudflare Access app (only the recovery operator on its allow list)
-- and open only while the deploy variable MEMBERS_RECOVERY_UNTIL names a time less
-- than 24 hours ahead.
--
-- Local only for now, like 0001–0005: no live members database exists yet. 0001–0005
-- are unchanged; this file only adds tables and triggers. 0006 is kept for the receipt
-- e-mail.

-- One row, written once by the first registration ("bootstrap") and never removed:
-- that the database was set up, and which member is the recovery operator. While it is
-- missing nothing but the first registration can run on the recovery path; once it is
-- there, the first registration is refused for good, even if every president is later
-- gone (that is a recovery). needs_recovery_since is set when an emergency lockout left
-- the current semester with no usable president, and cleared by the "resume" operation;
-- while it is set the staff and recruiting admin APIs refuse everything.
CREATE TABLE IF NOT EXISTS recovery_state (
	id                    INTEGER PRIMARY KEY CHECK (id = 1),
	initialized_at        TEXT NOT NULL,
	operator_member       TEXT NOT NULL REFERENCES members(member_id),
	needs_recovery_since  TEXT
);
CREATE TRIGGER IF NOT EXISTS recovery_state_no_delete BEFORE DELETE ON recovery_state
BEGIN SELECT RAISE(ABORT, 'recovery_state is kept'); END;
CREATE TRIGGER IF NOT EXISTS recovery_state_fixed BEFORE UPDATE OF id, initialized_at, operator_member ON recovery_state
BEGIN SELECT RAISE(ABORT, 'recovery_state: only needs_recovery_since changes'); END;

-- One row per recovery operation that went through (never changed or removed). op_id
-- is the page's id: the same id runs once. operator = the recovery operator's member id
-- (for the first registration, the member it created). presidents_after = usable
-- presidents of the semester right after it. No name, e-mail address or free text.
CREATE TABLE IF NOT EXISTS recovery_operations (
	op_id             TEXT PRIMARY KEY CHECK (length(op_id) = 32 AND op_id NOT GLOB '*[^0-9a-f]*'),
	kind              TEXT NOT NULL CHECK (kind IN ('bootstrap', 'grant_h', 'revoke_h', 'lockout', 'email', 'resume')),
	operator          TEXT NOT NULL REFERENCES members(member_id),
	target_member     TEXT NOT NULL REFERENCES members(member_id),
	season            TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	reason_code       TEXT NOT NULL CHECK (reason_code IN ('initial', 'unreachable', 'lost_email', 'compromised', 'no_successor', 'resolved')),
	presidents_after  INTEGER NOT NULL CHECK (presidents_after >= 0),
	request_hash      TEXT NOT NULL CHECK (length(request_hash) = 64),
	at                TEXT NOT NULL,
	CHECK ((kind = 'bootstrap') = (reason_code = 'initial')),
	CHECK ((kind = 'resume') = (reason_code = 'resolved'))
);

-- How the operator checked who the person is, one row per kind of evidence (codes only).
CREATE TABLE IF NOT EXISTS recovery_evidence (
	op_id  TEXT NOT NULL REFERENCES recovery_operations(op_id),
	code   TEXT NOT NULL CHECK (code IN ('in_person', 'video_call', 'club_channel', 'staff_confirm')),
	PRIMARY KEY (op_id, code)
);

-- The write ids of an operation's steps, in order (each also has its audit_log row).
CREATE TABLE IF NOT EXISTS recovery_op_steps (
	op_id     TEXT NOT NULL REFERENCES recovery_operations(op_id),
	seq       INTEGER NOT NULL CHECK (seq >= 0),
	write_id  TEXT NOT NULL UNIQUE,
	PRIMARY KEY (op_id, seq)
);

-- A new sign-in address proved by signing in with it (the e-mail recovery). Only the
-- SHA-256 of the address is kept. A claim is good for 30 minutes and once.
CREATE TABLE IF NOT EXISTS recovery_claims (
	email_hash  TEXT PRIMARY KEY CHECK (length(email_hash) = 64 AND email_hash NOT GLOB '*[^0-9a-f]*'),
	claimed_at  TEXT NOT NULL,
	used_by_op  TEXT REFERENCES recovery_operations(op_id)
);

-- A usable president who signed in through the staff Access app while recovery was
-- needed: "resume" waits for one made after the lockout. email_id is the address row
-- they signed in with (its id, never the address): a sign-in counts only while that
-- row is still live, so replacing the address makes an earlier sign-in worthless. A
-- purge deletes address rows: their sign-ins go with them (ON DELETE CASCADE), so a
-- purge or a re-applied deletion ledger is never blocked by this table.
CREATE TABLE IF NOT EXISTS recovery_signins (
	signin_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id  TEXT NOT NULL REFERENCES members(member_id),
	email_id   INTEGER NOT NULL REFERENCES member_emails(email_id) ON DELETE CASCADE,
	season     TEXT NOT NULL,
	at         TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS recovery_operations_kept_u BEFORE UPDATE ON recovery_operations
BEGIN SELECT RAISE(ABORT, 'recovery_operations are kept as they are'); END;
CREATE TRIGGER IF NOT EXISTS recovery_operations_kept_d BEFORE DELETE ON recovery_operations
BEGIN SELECT RAISE(ABORT, 'recovery_operations are kept as they are'); END;
CREATE TRIGGER IF NOT EXISTS recovery_evidence_kept_u BEFORE UPDATE ON recovery_evidence
BEGIN SELECT RAISE(ABORT, 'recovery_evidence is kept as it is'); END;
CREATE TRIGGER IF NOT EXISTS recovery_evidence_kept_d BEFORE DELETE ON recovery_evidence
BEGIN SELECT RAISE(ABORT, 'recovery_evidence is kept as it is'); END;
CREATE TRIGGER IF NOT EXISTS recovery_op_steps_kept_u BEFORE UPDATE ON recovery_op_steps
BEGIN SELECT RAISE(ABORT, 'recovery_op_steps are kept as they are'); END;
CREATE TRIGGER IF NOT EXISTS recovery_op_steps_kept_d BEFORE DELETE ON recovery_op_steps
BEGIN SELECT RAISE(ABORT, 'recovery_op_steps are kept as they are'); END;
-- An unused claim can be made again (a newer claimed_at) or marked used, once; a used
-- one never changes again. None is removed.
CREATE TRIGGER IF NOT EXISTS recovery_claims_used_once BEFORE UPDATE ON recovery_claims
WHEN OLD.used_by_op IS NOT NULL OR NEW.email_hash <> OLD.email_hash
BEGIN SELECT RAISE(ABORT, 'recovery_claims: used once'); END;
CREATE TRIGGER IF NOT EXISTS recovery_claims_kept BEFORE DELETE ON recovery_claims
BEGIN SELECT RAISE(ABORT, 'recovery_claims are kept'); END;
