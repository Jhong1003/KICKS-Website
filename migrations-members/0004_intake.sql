-- KICKS recruitment, Admin-3: applications taken by staff, answer corrections, duplicate
-- links, withdrawals and each semester's selection end date. Same database; 0001–0003
-- are not changed. Local only for now: no live database, no route on the site.
--
--   * intake_records: how a staff-entered application came in — an approved exception
--     (R05) or a response moved over from the backup Google Form (R06) — who entered it
--     and when, the reason, whether the applicant has confirmed it (only when they really
--     did), and for a backup response its response id (once per semester), the time the
--     applicant sent it and the form's label when known (never made up), and the
--     questions that form did not collect.
--   * answer_corrections: corrected answers, added and never changed; the original answer
--     in submissions stays as it was. The latest correction of a question counts.
--   * submission_links: a duplicate application linked to the one kept (same person,
--     checked by H/V); both originals stay. Unlinking is a new state on the row, never a
--     delete. An application can't be deleted while live duplicates point at it.
--   * withdrawals: a withdrawal at the applicant's request (KakaoTalk or e-mail, identity
--     checked). Not a deletion; there is no undo.
--   * selection_periods: the day a semester's selection ended, set once by the president.
-- Rows here go with their application when it is deleted (submit.js, one batch).

CREATE TABLE IF NOT EXISTS intake_records (
	submission_id        TEXT PRIMARY KEY REFERENCES submissions(submission_id),
	season               TEXT NOT NULL,
	source               TEXT NOT NULL CHECK (source IN ('exception', 'backup_form')),
	reason               TEXT NOT NULL CHECK (length(trim(reason)) > 0),
	entered_at           TEXT NOT NULL,
	entered_by           TEXT NOT NULL,
	confirmed_at         TEXT,
	confirmed_by         TEXT,
	source_response_id   TEXT,
	source_submitted_at  TEXT,
	source_form_label    TEXT,
	not_collected_json   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(not_collected_json)),
	write_id             TEXT,
	CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL)),
	CHECK ((source = 'backup_form') = (source_response_id IS NOT NULL)),
	CHECK (source = 'backup_form' OR (source_submitted_at IS NULL AND source_form_label IS NULL AND not_collected_json = '[]'))
);
CREATE UNIQUE INDEX IF NOT EXISTS intake_backup_response ON intake_records(season, source_response_id) WHERE source_response_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS answer_corrections (
	correction_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	submission_id  TEXT NOT NULL REFERENCES submissions(submission_id),
	question_id    TEXT NOT NULL,
	value_json     TEXT NOT NULL CHECK (json_valid(value_json)),
	reason         TEXT NOT NULL CHECK (length(trim(reason)) > 0),
	at             TEXT NOT NULL,
	by             TEXT NOT NULL,
	write_id       TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS answer_corrections_kept BEFORE UPDATE ON answer_corrections
BEGIN
	SELECT RAISE(ABORT, 'corrections are added, not changed');
END;
CREATE INDEX IF NOT EXISTS answer_corrections_by_app ON answer_corrections(submission_id, question_id, correction_id);

CREATE TABLE IF NOT EXISTS submission_links (
	link_id        INTEGER PRIMARY KEY AUTOINCREMENT,
	duplicate_id   TEXT NOT NULL REFERENCES submissions(submission_id),
	primary_id     TEXT NOT NULL REFERENCES submissions(submission_id),
	reason         TEXT NOT NULL CHECK (length(trim(reason)) > 0),
	linked_at      TEXT NOT NULL,
	linked_by      TEXT NOT NULL,
	unlinked_at    TEXT,
	unlinked_by    TEXT,
	unlink_reason  TEXT,
	write_id       TEXT,
	CHECK (duplicate_id <> primary_id),
	CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL) AND (unlinked_at IS NULL) = (unlink_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS submission_links_live ON submission_links(duplicate_id) WHERE unlinked_at IS NULL;
CREATE TRIGGER IF NOT EXISTS submission_links_unlink_only BEFORE UPDATE ON submission_links
WHEN OLD.unlinked_at IS NOT NULL OR NEW.duplicate_id <> OLD.duplicate_id OR NEW.primary_id <> OLD.primary_id OR NEW.reason <> OLD.reason
	OR NEW.linked_at <> OLD.linked_at OR NEW.linked_by <> OLD.linked_by
BEGIN
	SELECT RAISE(ABORT, 'a link is only ever unlinked, once');
END;
-- The application a live duplicate points at stays until the link is undone.
CREATE TRIGGER IF NOT EXISTS submissions_keep_linked_primary BEFORE DELETE ON submissions
WHEN EXISTS (SELECT 1 FROM submission_links WHERE primary_id = OLD.submission_id AND unlinked_at IS NULL)
BEGIN
	SELECT RAISE(ABORT, 'has_duplicates');
END;

CREATE TABLE IF NOT EXISTS withdrawals (
	submission_id      TEXT PRIMARY KEY REFERENCES submissions(submission_id),
	channel            TEXT NOT NULL CHECK (channel IN ('kakao', 'email')),
	identity_verified  INTEGER NOT NULL CHECK (identity_verified = 1),
	at                 TEXT NOT NULL,
	by                 TEXT NOT NULL,
	write_id           TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS withdrawals_kept BEFORE UPDATE ON withdrawals
BEGIN
	SELECT RAISE(ABORT, 'a withdrawal is not changed or undone');
END;

CREATE TABLE IF NOT EXISTS selection_periods (
	season             TEXT PRIMARY KEY REFERENCES recruitment_settings(season),
	selection_ended_on TEXT NOT NULL CHECK (selection_ended_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	set_at             TEXT NOT NULL,
	set_by             TEXT NOT NULL,
	write_id           TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS selection_periods_kept BEFORE UPDATE ON selection_periods
BEGIN
	SELECT RAISE(ABORT, 'the selection end date is set once');
END;
CREATE TRIGGER IF NOT EXISTS selection_periods_not_removed BEFORE DELETE ON selection_periods
BEGIN
	SELECT RAISE(ABORT, 'the selection end date is set once');
END;
