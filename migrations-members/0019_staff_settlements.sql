-- The staff page's 정산 (agenda 8-1, items 2, 3 and 6): money one member paid for others, such
-- as a staff member paying for a meal, owed back to them by the people in it. Kept apart from
-- the club ledger (kicks-finance): nothing here is club money and nothing here reaches it.
-- Rules: src/lib/staff/settle.js. Earlier files are unchanged.
--
-- Who sees and handles a settlement: the staff member who registered it, while they hold a
-- staff role this semester; once they hold none (their role ended, inactive, purged), the
-- semester's president. No other staff member sees it. The people in it see only their own
-- share (My KICKS, a later step).

CREATE TABLE IF NOT EXISTS settlements (
	settle_id   INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	-- SHA-256 of who sent what first: a resend with the same client_id must be the same request.
	add_key     TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'),
	title       TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 40 AND title = trim(title)),
	spent_on    TEXT NOT NULL CHECK (spent_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	-- How to send the money (Venmo, Zelle …), shown to the people in it. Optional.
	pay_note    TEXT CHECK (pay_note IS NULL OR (length(trim(pay_note)) BETWEEN 1 AND 100 AND pay_note = trim(pay_note))),
	created_by  TEXT NOT NULL REFERENCES members(member_id),
	created_at  TEXT NOT NULL,
	cancelled_at TEXT,
	cancelled_by TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);
CREATE INDEX IF NOT EXISTS settlements_by_creator ON settlements (created_by);

-- One row per person and settlement. state: open (owed), paid (the registrant saw the money),
-- cancelled (the settlement was cancelled before this share was paid), removed (taken off
-- before any money). refund_cents: how much of a paid share went back, never more than it.
CREATE TABLE IF NOT EXISTS settlement_shares (
	share_id    INTEGER PRIMARY KEY AUTOINCREMENT,
	settle_id   INTEGER NOT NULL REFERENCES settlements(settle_id),
	member_id   TEXT NOT NULL REFERENCES members(member_id),
	sort_order  INTEGER NOT NULL,
	cents       INTEGER NOT NULL CHECK (cents BETWEEN 1 AND 10000000),
	state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'paid', 'cancelled', 'removed')),
	paid_at     TEXT,
	paid_by     TEXT,
	refund_cents INTEGER NOT NULL DEFAULT 0 CHECK (refund_cents >= 0 AND refund_cents <= cents),
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((state = 'paid') = (paid_at IS NOT NULL) AND (paid_at IS NULL) = (paid_by IS NULL)),
	CHECK (state = 'paid' OR refund_cents = 0),
	UNIQUE (settle_id, member_id),
	UNIQUE (share_id, member_id)                -- for settlement_reports' key below
);
CREATE INDEX IF NOT EXISTS settlement_shares_by_member ON settlement_shares (member_id);

-- 송금했어요: a person in the settlement says they sent their share (written by My KICKS, a
-- later step). Never money: the registrant confirms the payment (the report is accepted in the
-- same batch) or turns it down with a reason the person sees. One open report per share.
CREATE TABLE IF NOT EXISTS settlement_reports (
	report_id   INTEGER PRIMARY KEY AUTOINCREMENT,
	share_id    INTEGER NOT NULL REFERENCES settlement_shares(share_id),
	member_id   TEXT NOT NULL REFERENCES members(member_id),
	-- the amount the member saw when they said it (the share's amount then; a resend must say the same)
	cents       INTEGER NOT NULL CHECK (cents > 0),
	client_id   TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	reported_at TEXT NOT NULL,
	state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'rejected', 'withdrawn')),
	closed_at   TEXT,
	closed_by   TEXT,
	reason      TEXT CHECK (reason IS NULL OR (length(trim(reason)) BETWEEN 1 AND 80 AND reason = trim(reason))),
	write_id    TEXT NOT NULL,
	CHECK ((state = 'open') = (closed_at IS NULL) AND (closed_at IS NULL) = (closed_by IS NULL)),
	CHECK ((state = 'rejected') = (reason IS NOT NULL)),
	-- a report is only ever about the reporter's own share
	FOREIGN KEY (share_id, member_id) REFERENCES settlement_shares (share_id, member_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_settle_report ON settlement_reports (share_id) WHERE state = 'open';

-- Every change, ids and amounts only: what was done, to which share, before and after.
CREATE TABLE IF NOT EXISTS settlement_log (
	log_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	settle_id   INTEGER NOT NULL REFERENCES settlements(settle_id),
	share_id    INTEGER REFERENCES settlement_shares(share_id),
	action      TEXT NOT NULL CHECK (action IN ('add', 'edit', 'share_add', 'share_remove', 'amount', 'pay', 'unpay', 'refund', 'cancel', 'report_reject')),
	before_cents INTEGER,
	after_cents INTEGER,
	-- 1 when the president acted on a settlement whose registrant no longer holds a staff role.
	for_other   INTEGER NOT NULL DEFAULT 0 CHECK (for_other IN (0, 1)),
	by_member   TEXT NOT NULL,
	at          TEXT NOT NULL,
	write_id    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_log_by_settlement ON settlement_log (settle_id);
