-- KICKS recruitment, Admin-2: evaluations, contact records and selection records for the
-- applications in 0002. Same database; 0001 and 0002 are not changed. Local only for
-- now: no live database, no route on the site.
--
--   * selection_leads: the board member in charge of a track's selection proposals
--     ("담당 보드"), given and taken back by the president or vice president; the same
--     shape as assignments (0001), kept apart because a lead is per track only.
--   * evaluations / evaluation_scores: one evaluation per application, track, kind and
--     evaluator (assignments 'evaluator' for app:<id>). Each item is 1-5 or N/A (na = 1,
--     score empty) — never turned into 0 or 3, and nothing here adds scores up.
--   * evaluation_corrections: the president's or vice president's exception fixes — the
--     reason and the values before, kept for good.
--   * contact_log: when, who, what kind and the status of a contact — never its text.
--   * selection_records: proposals, the president's final decision and the applicant's
--     answer, one row each, added and never changed (the latest row counts).
-- Rows here go with their application when it is deleted (submit.js, one batch); the
-- deletion ledger stays ids only.

CREATE TABLE IF NOT EXISTS selection_leads (
	lead_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id    TEXT NOT NULL REFERENCES members(member_id),
	season       TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	track        TEXT NOT NULL CHECK (track IN ('player', 'pr', 'club', 'match')),
	assigned_at  TEXT NOT NULL,
	assigned_by  TEXT NOT NULL,
	revoked_at   TEXT,
	revoked_by   TEXT,
	write_id     TEXT,
	CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS selection_leads_live ON selection_leads(member_id, season, track) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS evaluations (
	evaluation_id     TEXT PRIMARY KEY CHECK (length(evaluation_id) = 32 AND evaluation_id NOT GLOB '*[^0-9a-f]*'),
	submission_id     TEXT NOT NULL REFERENCES submissions(submission_id),
	track             TEXT NOT NULL CHECK (track IN ('player', 'pr', 'club', 'match')),
	kind              TEXT NOT NULL CHECK (kind IN ('player_interview', 'open_field', 'manager_interview')),
	evaluator         TEXT NOT NULL REFERENCES members(member_id),
	criteria_version  TEXT NOT NULL,
	state             TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'submitted', 'finalized')),
	overall           TEXT,
	rev               INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
	created_at        TEXT NOT NULL,
	updated_at        TEXT NOT NULL,
	write_id          TEXT,
	UNIQUE (submission_id, track, kind, evaluator),
	CHECK ((kind = 'manager_interview') = (track <> 'player'))
);

CREATE TABLE IF NOT EXISTS evaluation_scores (
	evaluation_id  TEXT NOT NULL REFERENCES evaluations(evaluation_id),
	item           TEXT NOT NULL CHECK (item GLOB '[A-Z][A-Z][0-9][0-9]'),
	score          INTEGER CHECK (score IS NULL OR score BETWEEN 1 AND 5),
	na             INTEGER NOT NULL DEFAULT 0 CHECK (na IN (0, 1)),
	evidence       TEXT,
	PRIMARY KEY (evaluation_id, item),
	CHECK (na = 0 OR score IS NULL)
);

CREATE TABLE IF NOT EXISTS evaluation_corrections (
	correction_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	evaluation_id  TEXT NOT NULL REFERENCES evaluations(evaluation_id),
	at             TEXT NOT NULL,
	by             TEXT NOT NULL,
	reason         TEXT NOT NULL CHECK (length(trim(reason)) > 0),
	before_json    TEXT NOT NULL CHECK (json_valid(before_json)),
	write_id       TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS evaluation_corrections_kept BEFORE UPDATE ON evaluation_corrections
BEGIN
	SELECT RAISE(ABORT, 'corrections are kept as they were');
END;

CREATE TABLE IF NOT EXISTS contact_log (
	contact_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	submission_id  TEXT NOT NULL REFERENCES submissions(submission_id),
	track          TEXT CHECK (track IS NULL OR track IN ('player', 'pr', 'club', 'match')),
	kind           TEXT NOT NULL CHECK (kind IN ('interview', 'open_field', 'result')),
	status         TEXT NOT NULL CHECK (status IN ('contacted', 'confirmed', 'no_response')),
	at             TEXT NOT NULL,
	by             TEXT NOT NULL,
	write_id       TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS contact_log_kept BEFORE UPDATE ON contact_log
BEGIN
	SELECT RAISE(ABORT, 'contact records are added, not changed');
END;

CREATE TABLE IF NOT EXISTS selection_records (
	record_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	submission_id  TEXT NOT NULL REFERENCES submissions(submission_id),
	track          TEXT NOT NULL CHECK (track IN ('player', 'pr', 'club', 'match')),
	kind           TEXT NOT NULL CHECK (kind IN ('proposal', 'final', 'response')),
	value          TEXT NOT NULL,
	at             TEXT NOT NULL,
	by             TEXT NOT NULL,
	write_id       TEXT NOT NULL UNIQUE,
	CHECK ((kind IN ('proposal', 'final') AND value IN ('accept', 'reject', 'waitlist'))
		OR (kind = 'response' AND value IN ('accepted', 'declined', 'no_response')))
);
CREATE TRIGGER IF NOT EXISTS selection_records_kept BEFORE UPDATE ON selection_records
BEGIN
	SELECT RAISE(ABORT, 'selection records are added, not changed');
END;
CREATE INDEX IF NOT EXISTS selection_records_by_track ON selection_records(submission_id, track, record_id);
