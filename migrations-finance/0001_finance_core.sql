-- Club money (kicks-finance D1): one ledger per semester ("book", e.g. SP27).
-- Kept in its own database, apart from kicks-league and kicks-visits: the
-- public site build and the league data workflows never get access to it.
--
-- Rules (functions/api/finance.js, src/lib/finance-writes.js):
-- - Money is integer cents. Balances, income, spending, SORF received and
--   reimbursements paid are all worked out from the live rows of `entries`;
--   nothing keeps a second running total by hand.
-- - An entry is never deleted: it is voided (who, when, why), stays visible,
--   and drops out of every total. Amount fixes are logged in `changes` with
--   the old and new value.
-- - Each request runs as one D1 batch with a fresh server write_id; the
--   revision bump and the `changes` row run only where a row carries that
--   write_id, so a resend or a refused request leaves no trace.
-- - A dues payment and a reimbursement payout each have at most one live
--   entry (partial unique indexes below), so a double tap can't book twice.
-- - Receipts are private files in R2 (binding RECEIPTS); only their keys are here.

CREATE TABLE IF NOT EXISTS people (
	email       TEXT PRIMARY KEY,               -- lower case, as Access signs it in
	name        TEXT NOT NULL,
	-- president / treasurer: the whole ledger (same rights); staff: only their own reimbursements
	role        TEXT NOT NULL CHECK (role IN ('president', 'treasurer', 'staff')),
	added_at    TEXT NOT NULL,
	disabled_at TEXT                            -- set when someone leaves the board: access ends at once
);

CREATE TABLE IF NOT EXISTS books (
	book_id            TEXT PRIMARY KEY,        -- 'SP27'
	default_dues_cents INTEGER NOT NULL CHECK (default_dues_cents > 0),
	revision           INTEGER NOT NULL DEFAULT 0,  -- +1 on every change to the ledger (entries, opening balances)
	created_at         TEXT NOT NULL,
	created_by         TEXT NOT NULL
);

-- Money is held in more than one place (mostly a personal account for the
-- club, sometimes the RSO account): each has its own opening and balance.
CREATE TABLE IF NOT EXISTS money_accounts (
	account_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id       TEXT NOT NULL REFERENCES books(book_id),
	name          TEXT NOT NULL,
	opening_cents INTEGER NOT NULL,
	sort_order    INTEGER NOT NULL,
	write_id      TEXT,
	UNIQUE (book_id, name)
);

CREATE TABLE IF NOT EXISTS receipts (
	receipt_key  TEXT PRIMARY KEY,              -- R2 object key
	uploaded_by  TEXT NOT NULL,
	content_type TEXT NOT NULL,
	bytes        INTEGER NOT NULL,
	created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dues_members (
	member_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id    TEXT NOT NULL REFERENCES books(book_id),
	name       TEXT NOT NULL,
	player_id  TEXT,                            -- P001 when picked from the players list
	cents      INTEGER NOT NULL CHECK (cents > 0),
	waived     INTEGER NOT NULL DEFAULT 0 CHECK (waived IN (0, 1)),
	sort_order INTEGER NOT NULL,
	write_id   TEXT,
	UNIQUE (book_id, name)
);

-- SORF funding lines. Planned / applied / approved are what was asked and
-- granted; what actually came in is only ever the live `grant` entries.
CREATE TABLE IF NOT EXISTS grants (
	grant_id       INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id        TEXT NOT NULL REFERENCES books(book_id),
	client_id      TEXT NOT NULL UNIQUE,
	label          TEXT NOT NULL,
	planned_cents  INTEGER NOT NULL CHECK (planned_cents > 0),
	applied_cents  INTEGER CHECK (applied_cents > 0),
	approved_cents INTEGER CHECK (approved_cents >= 0),
	cancelled_at   TEXT,
	write_id       TEXT
);

-- Events (a dinner, the awards night, a tournament): entries and requests can
-- point at one, so each event's money in and out can be read on its own.
CREATE TABLE IF NOT EXISTS events (
	event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id      TEXT NOT NULL REFERENCES books(book_id),
	client_id    TEXT NOT NULL UNIQUE,
	name         TEXT NOT NULL,
	event_date   TEXT,
	cancelled_at TEXT,
	write_id     TEXT
);

-- The semester's plan per category (spending, or money expected in);
-- compared with the live entries, never used in a balance.
CREATE TABLE IF NOT EXISTS budgets (
	book_id   TEXT NOT NULL REFERENCES books(book_id),
	direction TEXT NOT NULL CHECK (direction IN ('income', 'expense')),
	category  TEXT NOT NULL,
	cents     INTEGER NOT NULL CHECK (cents >= 0),
	write_id  TEXT,
	PRIMARY KEY (book_id, direction, category)
);

CREATE TABLE IF NOT EXISTS reimbursements (
	req_id          INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id         TEXT NOT NULL REFERENCES books(book_id),
	client_id       TEXT NOT NULL UNIQUE,
	requester_email TEXT NOT NULL,
	requester_name  TEXT NOT NULL,
	purchase_date   TEXT NOT NULL,
	merchant        TEXT NOT NULL,
	purpose         TEXT NOT NULL,
	category        TEXT NOT NULL,
	cents           INTEGER NOT NULL CHECK (cents > 0),
	receipt_key     TEXT NOT NULL REFERENCES receipts(receipt_key),
	grant_id        INTEGER REFERENCES grants(grant_id),
	event_id        INTEGER REFERENCES events(event_id),
	status          TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'approved', 'rejected', 'withdrawn')),
	decided_by      TEXT,
	decided_at      TEXT,
	decision_note   TEXT,
	created_at      TEXT NOT NULL,
	write_id        TEXT
);

CREATE TABLE IF NOT EXISTS entries (
	entry_id         INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id          TEXT NOT NULL REFERENCES books(book_id),
	client_id        TEXT NOT NULL UNIQUE,      -- from the phone/browser, same on every resend
	account_id       INTEGER NOT NULL REFERENCES money_accounts(account_id),
	source           TEXT NOT NULL CHECK (source IN ('direct', 'dues', 'reimbursement', 'grant', 'transfer')),
	occurred_on      TEXT NOT NULL,             -- the real date money moved (YYYY-MM-DD)
	category         TEXT NOT NULL,
	merchant         TEXT,
	purpose          TEXT,
	cents            INTEGER NOT NULL CHECK (cents <> 0),  -- + in, - out
	receipt_key      TEXT REFERENCES receipts(receipt_key),
	linked_grant_id  INTEGER REFERENCES grants(grant_id),  -- spending paid for by a SORF line
	dues_member_id   INTEGER REFERENCES dues_members(member_id),
	reimbursement_id INTEGER REFERENCES reimbursements(req_id),
	grant_id         INTEGER REFERENCES grants(grant_id),  -- SORF money received
	transfer_id      TEXT,                      -- both halves of a move between accounts
	event_id         INTEGER REFERENCES events(event_id),
	recorded_at      TEXT NOT NULL,             -- server time
	recorded_by      TEXT NOT NULL,
	voided_at        TEXT,
	voided_by        TEXT,
	void_reason      TEXT,
	write_id         TEXT,
	void_write_id    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_dues_payment ON entries (dues_member_id)
	WHERE dues_member_id IS NOT NULL AND voided_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS one_live_payout ON entries (reimbursement_id)
	WHERE reimbursement_id IS NOT NULL AND voided_at IS NULL;
CREATE INDEX IF NOT EXISTS entries_by_book ON entries (book_id, occurred_on);
CREATE INDEX IF NOT EXISTS entries_by_write ON entries (write_id);

CREATE TABLE IF NOT EXISTS changes (
	change_id   INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id     TEXT NOT NULL,
	at          TEXT NOT NULL,
	by          TEXT NOT NULL,
	table_name  TEXT NOT NULL,
	row_key     TEXT NOT NULL,
	action      TEXT NOT NULL,
	before_json TEXT,
	after_json  TEXT,
	reason      TEXT,
	write_id    TEXT
);
CREATE INDEX IF NOT EXISTS changes_by_row ON changes (table_name, row_key);

-- Balance checks: the real balance seen on the bank app against the ledger,
-- with the revision at that moment, so a later change shows even if the
-- total happens to come out the same.
CREATE TABLE IF NOT EXISTS checks (
	check_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id      TEXT NOT NULL REFERENCES books(book_id),
	account_id   INTEGER NOT NULL REFERENCES money_accounts(account_id),
	checked_on   TEXT NOT NULL,
	actual_cents INTEGER NOT NULL,
	ledger_cents INTEGER NOT NULL,
	revision     INTEGER NOT NULL,
	by           TEXT NOT NULL,
	at           TEXT NOT NULL
);
