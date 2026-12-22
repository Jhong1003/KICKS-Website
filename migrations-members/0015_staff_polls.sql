-- The staff page, step 1 continued: polls (투표). Any staff member makes one, of two kinds:
-- 선택지 고르기 (choice: one pick each) or 시간 잡기 (time: every time that works). Each voter
-- may leave a one-line reason; everyone on the staff sees who picked what. The maker or the
-- president closes it early. Rules: src/lib/staff/board.js (addPoll, votePoll, pollReason,
-- closePoll). Earlier files are unchanged.
CREATE TABLE IF NOT EXISTS staff_polls (
	poll_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	kind        TEXT NOT NULL CHECK (kind IN ('choice', 'time')),
	title       TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 60 AND title = trim(title)),
	options     TEXT NOT NULL CHECK (json_valid(options) AND json_type(options) = 'array' AND json_array_length(options) BETWEEN 2 AND 12),
	-- The closing moment in UTC, "YYYY-MM-DDTHH:MM:SSZ" (typed as a Chicago time, turned into
	-- one exact moment when the poll is made), or none: open until someone closes it.
	closes_at   TEXT CHECK (closes_at IS NULL OR closes_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
	to_agenda   INTEGER NOT NULL CHECK (to_agenda IN (0, 1)),
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,
	closed_at   TEXT,
	closed_by   TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	add_key     TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'),
	CHECK ((closed_at IS NULL) = (closed_by IS NULL))
);

-- One row per voter and poll: the options picked (indexes into staff_polls.options) and a reason.
CREATE TABLE IF NOT EXISTS staff_poll_votes (
	poll_id    INTEGER NOT NULL REFERENCES staff_polls(poll_id),
	member_id  TEXT NOT NULL,
	picks      TEXT NOT NULL CHECK (json_valid(picks) AND json_type(picks) = 'array' AND json_array_length(picks) BETWEEN 1 AND 12),
	reason     TEXT CHECK (reason IS NULL OR (length(trim(reason)) BETWEEN 1 AND 80 AND reason = trim(reason))),
	at         TEXT NOT NULL,
	PRIMARY KEY (poll_id, member_id)
);
