-- Club charges besides the semester's dues (agenda 8-1): an official dinner the club itself
-- collects for, and the like. One charge, then one line per person with their own amount
-- (an equal split leaves the extra cents on the first lines, so the lines add up to the total).
-- A line is paid by one live income entry (source 'direct', charge_line_id set), booked only
-- when the treasurer has seen the money arrive; a refund is a live spending entry on the same
-- line, never more than was paid. Money a staff member paid for a meal out of their own
-- pocket is not here: that is a personal settlement, kept in the members database.
--
-- pay_reports: a member's "송금했어요" from My KICKS, for a dues line or a charge line. It is
-- never money and never in a total: it waits until the treasurer confirms the payment (which
-- books the entry and closes the report in one batch) or turns it down with a reason, or the
-- member takes it back. One open report per line.
--
-- dues_members.member_ref / charge_lines.member_ref: the kicks-members member id of the
-- person a line is for, so someone who isn't a league player can see their own line too.
-- A line with a member_ref belongs to that member; one without it, to whoever is linked to
-- its player_id. Ids only: the two databases are never joined in SQL.

CREATE TABLE IF NOT EXISTS charges (
	charge_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id       TEXT NOT NULL REFERENCES books(book_id),
	client_id     TEXT NOT NULL UNIQUE,         -- from the page, same on every resend
	title         TEXT NOT NULL,
	due_on        TEXT,                          -- YYYY-MM-DD, optional
	pay_note      TEXT,                          -- how to send the money, shown to the people charged
	category      TEXT NOT NULL,                 -- income category of the payments
	event_id      INTEGER REFERENCES events(event_id),
	created_at    TEXT NOT NULL,
	created_by    TEXT NOT NULL,
	cancelled_at  TEXT,
	cancelled_by  TEXT,
	cancel_reason TEXT,
	write_id      TEXT
);
CREATE INDEX IF NOT EXISTS charges_by_book ON charges (book_id);

CREATE TABLE IF NOT EXISTS charge_lines (
	line_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	charge_id  INTEGER NOT NULL REFERENCES charges(charge_id),
	name       TEXT NOT NULL,
	member_ref TEXT CHECK (member_ref IS NULL OR (member_ref GLOB 'M_[0-9A-Z]*' AND length(member_ref) = 18)),
	player_id  TEXT,
	cents      INTEGER NOT NULL CHECK (cents > 0),
	waived     INTEGER NOT NULL DEFAULT 0 CHECK (waived IN (0, 1)),
	sort_order INTEGER NOT NULL,
	write_id   TEXT,
	UNIQUE (charge_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS charge_line_member ON charge_lines (charge_id, member_ref) WHERE member_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS charge_line_player ON charge_lines (charge_id, player_id) WHERE player_id IS NOT NULL;

ALTER TABLE entries ADD COLUMN charge_line_id INTEGER REFERENCES charge_lines(line_id);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_charge_payment ON entries (charge_line_id)
	WHERE charge_line_id IS NOT NULL AND voided_at IS NULL AND cents > 0;
CREATE INDEX IF NOT EXISTS entries_by_charge_line ON entries (charge_line_id) WHERE charge_line_id IS NOT NULL;

ALTER TABLE dues_members ADD COLUMN member_ref TEXT CHECK (member_ref IS NULL OR (member_ref GLOB 'M_[0-9A-Z]*' AND length(member_ref) = 18));

CREATE TABLE IF NOT EXISTS pay_reports (
	report_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id        TEXT NOT NULL REFERENCES books(book_id),
	client_id      TEXT NOT NULL UNIQUE,        -- from the member's phone, same on every resend
	dues_member_id INTEGER REFERENCES dues_members(member_id),
	charge_line_id INTEGER REFERENCES charge_lines(line_id),
	member_ref     TEXT NOT NULL CHECK (member_ref GLOB 'M_[0-9A-Z]*' AND length(member_ref) = 18),
	cents          INTEGER NOT NULL CHECK (cents > 0),  -- what the line asked when it was reported
	pay_method     TEXT,
	reported_at    TEXT NOT NULL,
	state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'withdrawn', 'rejected', 'confirmed')),
	closed_at      TEXT,
	closed_by      TEXT,                        -- the treasurer's address, or the member id that took it back
	reason         TEXT,                        -- why it was turned down
	write_id       TEXT,
	CHECK ((dues_member_id IS NULL) <> (charge_line_id IS NULL)),
	CHECK ((state = 'open') = (closed_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_dues_report ON pay_reports (dues_member_id) WHERE state = 'open' AND dues_member_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_charge_report ON pay_reports (charge_line_id) WHERE state = 'open' AND charge_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pay_reports_by_book ON pay_reports (book_id, state);
CREATE INDEX IF NOT EXISTS pay_reports_by_member ON pay_reports (member_ref);
CREATE UNIQUE INDEX IF NOT EXISTS dues_member_ref ON dues_members (book_id, member_ref) WHERE member_ref IS NOT NULL;
