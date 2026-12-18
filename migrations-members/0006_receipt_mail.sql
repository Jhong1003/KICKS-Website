-- Receipt e-mail (Application C). 0001–0005, 0007 and 0008 are unchanged; 0006 was kept
-- free for this step and runs after them on a database that already has them.
--
-- email_outbox gets the states a send can be in. SQLite can't change a CHECK, so the table
-- is made again and the old rows copied in as 'skipped': rows written before sending
-- existed are never sent (no back-dated receipts). Nothing references email_outbox, and it
-- has no triggers or indexes of its own.
--
--   pending  → sending (claimed once with a new attempt_id; the day's count goes up in
--              the same batch)
--   sending  → sent (Gmail's message id) | failed (a clear refusal, its code)
--            | unknown (no answer / timeout: never re-sent by itself; staff check the
--              club Gmail's sent mail and mark it sent, or send it once more)
--            | pending (nothing was sent: no token, sending stopped, row gone)
--   a 'sending' row older than the lease (the Worker stopped mid-send) is shown to staff,
--   who mark it sent after checking the club Gmail, or send it once more.
--   skipped  (written before 0006)
-- Still no address and no text here: the sender reads the address from the application
-- when it sends, and the message is never stored.
CREATE TABLE email_outbox_0006 (
	outbox_id            TEXT PRIMARY KEY,
	submission_id        TEXT NOT NULL REFERENCES submissions(submission_id),
	kind                 TEXT NOT NULL CHECK (kind IN ('receipt')),
	status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'skipped')),
	created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	attempted_at         TEXT,
	sent_at              TEXT,
	provider_message_id  TEXT,
	error_code           TEXT,
	attempt_id           TEXT,   -- the current claim: finishing a send needs the same id
	write_id             TEXT,
	UNIQUE (submission_id, kind)
);
INSERT INTO email_outbox_0006 (outbox_id, submission_id, kind, status)
	SELECT outbox_id, submission_id, kind, 'skipped' FROM email_outbox;
DROP TABLE email_outbox;
ALTER TABLE email_outbox_0006 RENAME TO email_outbox;

-- One row: whether sending is stopped (Google refused the saved token). Set by the sender,
-- cleared only by the president after signing in to Google again.
CREATE TABLE IF NOT EXISTS mail_sender_state (
	id          INTEGER PRIMARY KEY CHECK (id = 1),
	stopped_at  TEXT,
	stop_code   TEXT,
	write_id    TEXT
);
INSERT OR IGNORE INTO mail_sender_state (id) VALUES (1);

-- Messages handed to Gmail per UTC day (receipts, resends and tests), counted when a send
-- is claimed, never lowered: the day's cap holds whatever happens to the rows later.
CREATE TABLE IF NOT EXISTS mail_daily (
	day  TEXT PRIMARY KEY CHECK (length(day) = 10),
	n    INTEGER NOT NULL CHECK (n >= 0)
);
