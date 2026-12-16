-- KICKS recruitment: the application forms as stored versions, the recruiting switches
-- for each semester, and the applications themselves. Same database as the members
-- tables (0001), which this file does not change: applications are their own tables,
-- and an application is never a member row (linking the two is a later step).
--
-- Local only for now (Application B-1): no live database, no route on the site.
--
-- How a submission is kept (src/lib/application/submit.js):
--   * recruitment_settings.rev goes up with every change to the switches below or the
--     form in use; a submission is saved only if the rev it was checked under is
--     still the current one (checked again inside the INSERT).
--   * submission_requests holds a hash of the applicant's random request key and a
--     fingerprint of what was sent: the same key and the same content get the same
--     receipt again, the same key with other content is refused, and a key whose
--     application was deleted stays "gone" with nothing else kept.
--   * answers are split by who may read them (general / contact / academic /
--     returning_opinion), one JSON column each.
--   * application_deletions keeps only the ids of deleted applications, so the
--     deletions can be applied again after a restore. No names, times or reasons.

-- One row per recruiting semester: spring or fall ('SP27', 'FA27'); there is no summer recruiting.
CREATE TABLE IF NOT EXISTS recruitment_settings (
	season            TEXT PRIMARY KEY CHECK (length(season) = 4 AND substr(season, 1, 2) IN ('SP', 'FA') AND substr(season, 3, 2) GLOB '[0-9][0-9]'),
	rev               INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
	paused            INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
	open_field_phase  TEXT NOT NULL DEFAULT 'before' CHECK (open_field_phase IN ('before', 'after'))
);

-- Players, and each manager team. A manager form is open while one of its teams is.
CREATE TABLE IF NOT EXISTS recruitment_windows (
	season  TEXT NOT NULL REFERENCES recruitment_settings(season),
	track   TEXT NOT NULL CHECK (track IN ('player', 'pr', 'club', 'match')),
	status  TEXT NOT NULL CHECK (status IN ('scheduled', 'open', 'closed')),
	PRIMARY KEY (season, track)
);

-- Every version of every form, kept as it was: never changed, never deleted.
CREATE TABLE IF NOT EXISTS form_versions (
	season           TEXT NOT NULL REFERENCES recruitment_settings(season),
	form_code        TEXT NOT NULL CHECK (form_code IN ('new_player', 'new_manager', 'returning_player', 'returning_manager')),
	version          INTEGER NOT NULL CHECK (version >= 1),
	definition_json  TEXT NOT NULL CHECK (json_valid(definition_json)),
	PRIMARY KEY (season, form_code, version)
);
CREATE TRIGGER IF NOT EXISTS form_versions_no_update BEFORE UPDATE ON form_versions
BEGIN
	SELECT RAISE(ABORT, 'form_versions are kept as they were');
END;
CREATE TRIGGER IF NOT EXISTS form_versions_no_delete BEFORE DELETE ON form_versions
BEGIN
	SELECT RAISE(ABORT, 'form_versions are kept as they were');
END;

-- The version each form takes applications on.
CREATE TABLE IF NOT EXISTS form_active (
	season     TEXT NOT NULL,
	form_code  TEXT NOT NULL,
	version    INTEGER NOT NULL,
	PRIMARY KEY (season, form_code),
	FOREIGN KEY (season, form_code, version) REFERENCES form_versions(season, form_code, version)
);

-- One application. submission_id is random (128 bits); reference is the number the
-- applicant sees (random, not a count).
CREATE TABLE IF NOT EXISTS submissions (
	submission_id      TEXT PRIMARY KEY CHECK (length(submission_id) = 32 AND submission_id NOT GLOB '*[^0-9a-f]*'),
	reference          TEXT NOT NULL UNIQUE,
	season             TEXT NOT NULL,
	form_code          TEXT NOT NULL,
	version            INTEGER NOT NULL,
	rev                INTEGER NOT NULL,              -- the settings rev it was checked under
	open_field_phase   TEXT CHECK (open_field_phase IS NULL OR open_field_phase IN ('before', 'after')),
	submitted_at       TEXT NOT NULL,
	answers_general    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_general)),
	answers_contact    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_contact)),
	answers_academic   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_academic)),
	answers_opinion    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_opinion)),
	FOREIGN KEY (season, form_code, version) REFERENCES form_versions(season, form_code, version)
);

-- One row per request key (SHA-256 of it, never the key itself).
CREATE TABLE IF NOT EXISTS submission_requests (
	key_hash       TEXT PRIMARY KEY CHECK (length(key_hash) = 64),
	state          TEXT NOT NULL CHECK (state IN ('done', 'gone')),
	payload_hash   TEXT,
	submission_id  TEXT UNIQUE REFERENCES submissions(submission_id),
	CHECK ((state = 'done' AND payload_hash IS NOT NULL AND submission_id IS NOT NULL)
		OR (state = 'gone' AND payload_hash IS NULL AND submission_id IS NULL))
);

-- What the application is for: 'player', or one row per manager team picked.
CREATE TABLE IF NOT EXISTS selection_tracks (
	submission_id  TEXT NOT NULL REFERENCES submissions(submission_id),
	track          TEXT NOT NULL CHECK (track IN ('player', 'pr', 'club', 'match')),
	status         TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received')),
	PRIMARY KEY (submission_id, track)
);

-- The receipt e-mail to send (sending is a later step). No address or text here: the
-- sender reads them from the application when it sends.
CREATE TABLE IF NOT EXISTS email_outbox (
	outbox_id      TEXT PRIMARY KEY,
	submission_id  TEXT NOT NULL REFERENCES submissions(submission_id),
	kind           TEXT NOT NULL CHECK (kind IN ('receipt')),
	status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending')),
	UNIQUE (submission_id, kind)
);

-- Deleted applications: the id only.
CREATE TABLE IF NOT EXISTS application_deletions (
	submission_id  TEXT PRIMARY KEY
);
