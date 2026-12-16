-- KICKS members: one permanent member id per person, the e-mail addresses they sign
-- in with, their status each semester, the staff roles they hold, and the tasks
-- assigned to them one by one. Who may do what is decided from these rows on every
-- request (src/lib/members/authz.js); a missing row means "no".
--
-- Local only for now: this database is not created on Cloudflare yet. Nothing here
-- is connected to the league or finance databases, and their accounts/people
-- lists are not copied in.
--
-- Write ids: every change runs as one batch that first claims a fresh write_id
-- (write_claims, so a reused id stops the batch), stamps it on the row it really
-- changed, and writes the audit row only where that write_id is found. A change that
-- does nothing leaves no audit row (same rule as league-writes).

CREATE TABLE IF NOT EXISTS members (
	member_id     TEXT PRIMARY KEY CHECK (member_id GLOB 'M_[0-9A-Z]*' AND length(member_id) = 18),
	display_name  TEXT CHECK (display_name IS NULL OR length(trim(display_name)) > 0),
	created_at    TEXT NOT NULL,
	created_by    TEXT NOT NULL,              -- member_id of whoever added them, or 'setup'
	purged_at     TEXT,                       -- personal details removed (approved deletion only)
	write_id      TEXT,
	CHECK ((purged_at IS NULL) = (display_name IS NOT NULL))
);

-- Sign-in addresses. One active owner per address; a removed address stays as history.
CREATE TABLE IF NOT EXISTS member_emails (
	email_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id   TEXT NOT NULL REFERENCES members(member_id),
	email       TEXT NOT NULL CHECK (email = lower(trim(email)) AND email LIKE '%_@_%'),
	added_at    TEXT NOT NULL,
	added_by    TEXT NOT NULL,
	removed_at  TEXT,
	removed_by  TEXT,
	write_id    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS member_emails_active ON member_emails(email) WHERE removed_at IS NULL;

-- Status per semester ('SP27'). Only an 'active' row for the semester counts.
CREATE TABLE IF NOT EXISTS member_terms (
	member_id   TEXT NOT NULL REFERENCES members(member_id),
	season      TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	status      TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
	changed_at  TEXT NOT NULL,
	changed_by  TEXT NOT NULL,
	reason      TEXT,
	write_id    TEXT,
	PRIMARY KEY (member_id, season)
);

-- Staff roles for a semester (15 Permission Matrix §2). More than one role = held together.
-- EB = H, V, MD, TR, TD; STAFF = EB + PR, CL, MM. EV and CT are assignments, not roles.
CREATE TABLE IF NOT EXISTS role_grants (
	grant_id       INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id      TEXT NOT NULL REFERENCES members(member_id),
	season         TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	role           TEXT NOT NULL CHECK (role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	granted_at     TEXT NOT NULL,
	granted_by     TEXT NOT NULL,
	revoked_at     TEXT,
	revoked_by     TEXT,
	revoke_reason  TEXT,
	write_id       TEXT,
	CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS role_grants_live ON role_grants(member_id, season, role) WHERE revoked_at IS NULL;

-- One task given to one person: an evaluator (EV), a contact person (CT), or someone
-- allowed to take a manual application or a withdrawal (PM-B). scope says which:
-- a track ('Player', 'PR', 'Club', 'Match') or one application ('app:<id>'), or '*'.
CREATE TABLE IF NOT EXISTS assignments (
	assignment_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id      TEXT NOT NULL REFERENCES members(member_id),
	season         TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	kind           TEXT NOT NULL CHECK (kind IN ('evaluator', 'contact', 'intake', 'withdrawal')),
	scope          TEXT NOT NULL CHECK (length(scope) > 0),
	assigned_at    TEXT NOT NULL,
	assigned_by    TEXT NOT NULL,
	revoked_at     TEXT,
	revoked_by     TEXT,
	write_id       TEXT,
	CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS assignments_live ON assignments(member_id, season, kind, scope) WHERE revoked_at IS NULL;

-- Every write_id a batch has used, changed something or not. Inserted first in each
-- batch, so the same id can never run twice, and "ran, changed nothing" can be told
-- apart from "never ran" (writeOutcome in writes.js).
CREATE TABLE IF NOT EXISTS write_claims (
	write_id  TEXT PRIMARY KEY,
	at        TEXT NOT NULL
);

-- Who changed what. Ids and codes only: never a name, an e-mail address, an answer
-- or a reason written in free text.
CREATE TABLE IF NOT EXISTS audit_log (
	audit_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	at           TEXT NOT NULL,
	actor        TEXT NOT NULL,               -- member_id, or 'setup'
	action       TEXT NOT NULL,
	target_type  TEXT NOT NULL,
	target_id    TEXT NOT NULL,
	write_id     TEXT NOT NULL UNIQUE
);

-- Approved removals of personal details (expiry or a deletion request), one row per
-- person. No personal details here, so the list can be copied out and kept with the
-- encrypted backups, and applied again after restoring an older backup. done_at and
-- done_by are always the original removal's, also in a restored copy; when it was
-- applied again is in audit_log ('member.purge.reapply').
CREATE TABLE IF NOT EXISTS deletion_ledger (
	ledger_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	subject_type  TEXT NOT NULL CHECK (subject_type IN ('member')),
	subject_id    TEXT NOT NULL,
	reason_code   TEXT NOT NULL CHECK (reason_code IN ('expired', 'request')),
	done_at       TEXT NOT NULL,
	done_by       TEXT NOT NULL,
	write_id      TEXT NOT NULL UNIQUE,
	UNIQUE (subject_type, subject_id)
);
