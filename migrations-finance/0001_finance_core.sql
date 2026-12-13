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
	disabled_at TEXT,                           -- set when someone leaves the board: access ends at once
	write_id    TEXT
);

CREATE TABLE IF NOT EXISTS books (
	book_id            TEXT PRIMARY KEY,        -- 'SP27'
	default_dues_cents INTEGER NOT NULL CHECK (default_dues_cents > 0),
	-- set when the next semester carries on from this book: nothing dated on or after it goes in here
	ends_on            TEXT,
	carried_from       TEXT,                    -- the book this one carried on from (opening balances, open items)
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
	-- held: club money kept in someone's personal account, checked by the club's own deposits and
	--       withdrawals on the statement (the account's whole balance includes personal money);
	-- bank: an account holding only club money (the RSO account), checked by its balance.
	kind          TEXT NOT NULL DEFAULT 'held' CHECK (kind IN ('held', 'bank')),
	opening_cents INTEGER NOT NULL,
	-- the day the opening balance is as of: nothing dated before it goes in this book
	-- (that money is already in the opening balance)
	opening_on    TEXT NOT NULL,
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

-- SORF: one application (a "신청") holds a list of items. Each item is
-- requested, then approved or denied; an approved item is bought with club
-- money first (a direct entry, or a staff member's reimbursement, that points
-- at the item), the refund is asked for, and the refund money comes in as a
-- `grant` entry that covers one or several items (refund_items). Approval and
-- asking never touch a balance: only purchases and refunds received do.
CREATE TABLE IF NOT EXISTS grants (
	grant_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id      TEXT NOT NULL REFERENCES books(book_id),
	client_id    TEXT NOT NULL UNIQUE,
	label        TEXT NOT NULL,
	carried_from INTEGER,                       -- the application in the previous book this one carries on
	cancelled_at TEXT,
	write_id     TEXT
);

CREATE TABLE IF NOT EXISTS grant_items (
	item_id             INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id             TEXT NOT NULL REFERENCES books(book_id),
	grant_id            INTEGER NOT NULL REFERENCES grants(grant_id),
	client_id           TEXT NOT NULL UNIQUE,
	name                TEXT NOT NULL,
	requested_cents     INTEGER NOT NULL CHECK (requested_cents > 0),
	decision            TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'denied')),
	approved_cents      INTEGER CHECK (approved_cents >= 0),
	refund_requested_on TEXT,                   -- the day the refund paperwork went in
	-- No more refund money is coming for this item (less than it cost was paid): closed with why.
	refund_closed_at    TEXT,
	refund_close_reason TEXT,
	-- carried on from the previous book: what was bought there and not refunded yet (counts as bought here)
	carried_from        INTEGER,
	carried_bought_cents INTEGER NOT NULL DEFAULT 0,
	carried_to          TEXT,                   -- moved to the next book: nothing more happens to it here
	sort_order          INTEGER NOT NULL,
	write_id            TEXT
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
	grant_item_id   INTEGER REFERENCES grant_items(item_id),
	event_id        INTEGER REFERENCES events(event_id),
	-- carried: approved and unpaid when the semester ended; it goes on in the next book (carried_to)
	status          TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'approved', 'rejected', 'withdrawn', 'carried')),
	carried_from    INTEGER,
	carried_to      TEXT,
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
	grant_item_id    INTEGER REFERENCES grant_items(item_id),  -- a SORF item bought with this money
	transfer_id      TEXT,                      -- both halves of a move between accounts
	event_id         INTEGER REFERENCES events(event_id),
	pay_method       TEXT,                      -- Zelle / Venmo / 현금 / ... (helps matching the bank statement)
	-- receipt: an itemised receipt; payment: only proof of payment (bank or Zelle screenshot)
	proof            TEXT NOT NULL DEFAULT 'receipt' CHECK (proof IN ('receipt', 'payment')),
	note             TEXT,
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

-- Which SORF items a refund received covers, and how much of it went to each
-- (one item, or several at once; the parts add up to the refund).
CREATE TABLE IF NOT EXISTS refund_items (
	entry_id INTEGER NOT NULL REFERENCES entries(entry_id),
	item_id  INTEGER NOT NULL REFERENCES grant_items(item_id),
	cents    INTEGER NOT NULL CHECK (cents > 0),
	PRIMARY KEY (entry_id, item_id)
);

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

-- Closed months: once a month is checked against the bank, it is locked.
-- Nothing dated in it can be added, fixed or voided until the president
-- opens it again (logged with a reason).
CREATE TABLE IF NOT EXISTS month_locks (
	book_id   TEXT NOT NULL REFERENCES books(book_id),
	month     TEXT NOT NULL,                    -- 'YYYY-MM'
	locked_at TEXT NOT NULL,
	locked_by TEXT NOT NULL,
	PRIMARY KEY (book_id, month)
);

-- Month-end checks, one account against its statement as of a date (as_of: the
-- statement's end date, checked_on: the day it was done). The ledger side is
-- stored as it stood, all from entries dated up to as_of, and read again later:
-- if it no longer matches, an older entry changed and the check is due again.
--   bank: actual_cents = the statement's balance, against ledger_cents.
--   held: actual_in / actual_out = the club's deposits and withdrawals on this
--         month's statement (month start .. as_of), against ledger_in / ledger_out.
-- A difference is allowed only with a note (money in transit, a cheque not yet
-- cleared). statement_kept: the statement PDF was saved in the club folder.
-- Held accounts are checked line by line: each ledger entry found on the
-- statement is marked (as it stood: a later change to its amount, date or
-- account undoes the mark), and each statement line missing from the ledger is
-- noted as a gap until it is entered (resolved) or removed with a reason.
-- The statement side of a held check is worked out from these.
CREATE TABLE IF NOT EXISTS check_marks (
	entry_id    INTEGER PRIMARY KEY REFERENCES entries(entry_id),
	book_id     TEXT NOT NULL REFERENCES books(book_id),
	account_id  INTEGER NOT NULL,
	occurred_on TEXT NOT NULL,
	cents       INTEGER NOT NULL,
	-- found: on this month's statement; deferred: not on it yet (timing), with why and when to look again
	state       TEXT NOT NULL DEFAULT 'found' CHECK (state IN ('found', 'deferred')),
	reason      TEXT,
	next_check  TEXT,
	marked_by   TEXT NOT NULL,
	marked_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS check_gaps (
	gap_id         INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id        TEXT NOT NULL REFERENCES books(book_id),
	account_id     INTEGER NOT NULL REFERENCES money_accounts(account_id),
	client_id      TEXT NOT NULL UNIQUE,
	occurred_on    TEXT NOT NULL,
	cents          INTEGER NOT NULL CHECK (cents <> 0),   -- + deposit, − withdrawal, as on the statement
	memo           TEXT NOT NULL,
	created_by     TEXT NOT NULL,
	created_at     TEXT NOT NULL,
	resolved_entry INTEGER REFERENCES entries(entry_id),  -- entered in the ledger afterwards
	removed_at     TEXT,
	remove_reason  TEXT
);

-- Drafts read from receipt photos and bank captures (a draft file made outside
-- the site, uploaded with its photos). A draft never touches the balance: the
-- treasurer checks it against its photo and books it as a direct entry
-- (status booked, entry_id) or drops it.
CREATE TABLE IF NOT EXISTS drafts (
	draft_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id      TEXT NOT NULL REFERENCES books(book_id),
	client_id    TEXT NOT NULL UNIQUE,
	batch        TEXT NOT NULL,                     -- one upload
	source_file  TEXT,                              -- the photo's file name in the upload
	receipt_key  TEXT,                              -- a photo of a dropped draft can be cleaned up later
	occurred_on  TEXT,
	direction    TEXT CHECK (direction IN ('income', 'expense')),
	cents        INTEGER CHECK (cents > 0),
	account_id   INTEGER REFERENCES money_accounts(account_id),
	merchant     TEXT,
	purpose      TEXT,
	category     TEXT,
	pay_method   TEXT,
	note         TEXT,
	flags        TEXT,                              -- what to look at (blurry amount, maybe the same as another draft)
	sources      TEXT,                              -- which fields came from the photo ("photo") or the last choice ("last"), JSON
	proof        TEXT,
	status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'booked', 'dropped')),
	entry_id     INTEGER REFERENCES entries(entry_id),
	drop_reason  TEXT,
	created_by   TEXT NOT NULL,
	created_at   TEXT NOT NULL,
	decided_by   TEXT,
	decided_at   TEXT
);

-- How many photos were read automatically each day (UTC), to stay inside the
-- free daily allowance of the AI service the site uses.
CREATE TABLE IF NOT EXISTS ai_reads (
	day   TEXT PRIMARY KEY,                         -- 'YYYY-MM-DD' (UTC)
	count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS checks (
	check_id       INTEGER PRIMARY KEY AUTOINCREMENT,
	book_id        TEXT NOT NULL REFERENCES books(book_id),
	account_id     INTEGER NOT NULL REFERENCES money_accounts(account_id),
	as_of          TEXT NOT NULL,
	checked_on     TEXT NOT NULL,
	kind           TEXT NOT NULL CHECK (kind IN ('held', 'bank')),
	actual_cents   INTEGER,
	actual_in      INTEGER,
	actual_out     INTEGER,
	ledger_cents   INTEGER NOT NULL,
	ledger_in      INTEGER NOT NULL,
	ledger_out     INTEGER NOT NULL,
	matched        INTEGER NOT NULL CHECK (matched IN (0, 1)),
	-- bank: statement − ledger; held: |deposits off| + |withdrawals off| (the amount not matched)
	difference_cents INTEGER NOT NULL,
	-- a difference only counts as explained with an amount that covers it and a note saying why
	explained_cents  INTEGER,
	next_check     TEXT,                        -- a timing difference: when to look for it again
	resolved_at    TEXT,                        -- that difference later cleared (the note stays)
	resolved_by    TEXT,
	resolve_note   TEXT,
	note           TEXT,
	statement_kept INTEGER NOT NULL CHECK (statement_kept IN (0, 1)),
	by             TEXT NOT NULL,
	at             TEXT NOT NULL
);
