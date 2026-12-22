-- The staff page, step 1 continued: what a meeting decided (회의 결정). The president writes
-- each decision during the meeting under its 안건 (topic); one with a role becomes that role's
-- task in the same batch, one without is kept as a record only ("기록만"). Rules:
-- src/lib/staff/board.js (addDecision, deleteDecision). Earlier files are unchanged; this one
-- adds a table and one column to staff_tasks.
CREATE TABLE IF NOT EXISTS staff_decisions (
	decision_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id    TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	meeting_on   TEXT NOT NULL CHECK (meeting_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	topic        TEXT NOT NULL CHECK (length(trim(topic)) BETWEEN 1 AND 40 AND topic = trim(topic)),
	body         TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 80 AND body = trim(body)),
	role         TEXT CHECK (role IS NULL OR role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	created_at   TEXT NOT NULL,
	created_by   TEXT NOT NULL,
	deleted_at   TEXT,
	deleted_by   TEXT,
	rev          INTEGER NOT NULL DEFAULT 0,
	write_id     TEXT NOT NULL,
	add_key      TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*')
);
CREATE INDEX IF NOT EXISTS staff_decisions_meeting ON staff_decisions(meeting_on);

-- The task a decision made (at most one per decision).
ALTER TABLE staff_tasks ADD COLUMN decision_id INTEGER REFERENCES staff_decisions(decision_id);
CREATE UNIQUE INDEX IF NOT EXISTS staff_tasks_decision ON staff_tasks(decision_id) WHERE decision_id IS NOT NULL;
