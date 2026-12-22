-- The staff page, step 2: getting ready for a meeting and keeping what it said (회의 준비, 회의록).
-- Rules: src/lib/staff/board.js (meeting and agenda functions). Earlier files are unchanged;
-- this one adds tables and one column to staff_decisions.
--
-- There is at most one meeting not ended yet: the next one (date and time may be unset), which
-- the president starts and ends. Agenda items, pre-meeting tasks and their answers belong to it
-- while their meeting_id is NULL; ending the meeting fills it in, in the same batch, and from then
-- on they are its record and take no more writes.
CREATE TABLE IF NOT EXISTS staff_meetings (
	meeting_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	meets_on    TEXT CHECK (meets_on IS NULL OR meets_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	meets_at    TEXT CHECK (meets_at IS NULL OR (meets_on IS NOT NULL AND meets_at GLOB '[0-2][0-9]:[0-5][0-9]')),
	held_on     TEXT CHECK (held_on IS NULL OR held_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	started_at  TEXT,
	started_by  TEXT,
	ended_at    TEXT,
	ended_by    TEXT,
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((started_at IS NULL) = (started_by IS NULL) AND (started_at IS NULL) = (held_on IS NULL)),
	CHECK ((ended_at IS NULL) = (ended_by IS NULL)),
	CHECK (ended_at IS NULL OR started_at IS NOT NULL)
);
-- Only one meeting that hasn't ended.
CREATE UNIQUE INDEX IF NOT EXISTS staff_meetings_next ON staff_meetings((ended_at IS NULL)) WHERE ended_at IS NULL;

-- What the next meeting will talk about. Anyone on the staff adds one (client_id, add_key as for
-- tasks); a poll made with "다음 회의 안건으로도 올리기" adds its own (poll_id, no client_id).
-- `ask` is the question put to everyone (의견 모으기); `talk` is what the meeting said (논의 내용),
-- written by the president during it.
CREATE TABLE IF NOT EXISTS staff_agenda (
	item_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT UNIQUE CHECK (client_id IS NULL OR (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*')),
	add_key     TEXT CHECK (add_key IS NULL OR (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*')),
	poll_id     INTEGER UNIQUE REFERENCES staff_polls(poll_id),
	meeting_id  INTEGER REFERENCES staff_meetings(meeting_id),
	title       TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 60 AND title = trim(title)),
	ask         TEXT CHECK (ask IS NULL OR (length(trim(ask)) BETWEEN 1 AND 80 AND ask = trim(ask))),
	talk        TEXT CHECK (talk IS NULL OR length(talk) BETWEEN 1 AND 2000),
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,
	deleted_at  TEXT,
	deleted_by  TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((client_id IS NULL) = (poll_id IS NOT NULL) AND (client_id IS NULL) = (add_key IS NULL)),
	CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)),
	CHECK (deleted_at IS NULL OR meeting_id IS NULL)
);
CREATE INDEX IF NOT EXISTS staff_agenda_meeting ON staff_agenda(meeting_id);

-- One answer per person to an item's question; "" takes it back (the row goes).
CREATE TABLE IF NOT EXISTS staff_agenda_answers (
	item_id    INTEGER NOT NULL REFERENCES staff_agenda(item_id),
	member_id  TEXT NOT NULL,
	body       TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 80 AND body = trim(body)),
	at         TEXT NOT NULL,
	PRIMARY KEY (item_id, member_id)
);

-- Something the president asks one role to do before the meeting (회의 전 할 일); anyone holding
-- the role, or the president, marks it done.
CREATE TABLE IF NOT EXISTS staff_meeting_prep (
	prep_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	add_key     TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'),
	meeting_id  INTEGER REFERENCES staff_meetings(meeting_id),
	role        TEXT NOT NULL CHECK (role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	body        TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 80 AND body = trim(body)),
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,
	done_at     TEXT,
	done_by     TEXT,
	deleted_at  TEXT,
	deleted_by  TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((done_at IS NULL) = (done_by IS NULL)),
	CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);
CREATE INDEX IF NOT EXISTS staff_meeting_prep_meeting ON staff_meeting_prep(meeting_id);

-- A decision made during a meeting names its agenda item (the old ones, written by date and
-- 안건, have none).
ALTER TABLE staff_decisions ADD COLUMN item_id INTEGER REFERENCES staff_agenda(item_id);

-- Polls already made with "다음 회의 안건으로도 올리기" go on the next meeting's agenda, as new ones will.
INSERT INTO staff_agenda (poll_id, title, created_at, created_by, write_id)
	SELECT poll_id, title, created_at, created_by, 'migration-0016' FROM staff_polls
	WHERE to_agenda = 1 AND poll_id NOT IN (SELECT poll_id FROM staff_agenda WHERE poll_id IS NOT NULL);
