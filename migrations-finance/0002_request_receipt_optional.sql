-- A request the president files (for example paying back the board's start-up money, already in the
-- ledger) may come without a photo. SQLite can't drop NOT NULL in place, so the table is rebuilt with
-- the same columns and rows; entries keep pointing at the same req_id.
-- Payout entries point at requests, so their links are set aside first and put back after: dropping a
-- table that rows still point at fails even with deferred foreign keys.
PRAGMA defer_foreign_keys = true;

CREATE TABLE reimb_links_0002 (entry_id INTEGER PRIMARY KEY, req_id INTEGER NOT NULL);
INSERT INTO reimb_links_0002 SELECT entry_id, reimbursement_id FROM entries WHERE reimbursement_id IS NOT NULL;
UPDATE entries SET reimbursement_id = NULL WHERE reimbursement_id IS NOT NULL;

CREATE TABLE reimbursements_new (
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
	receipt_key     TEXT REFERENCES receipts(receipt_key),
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
INSERT INTO reimbursements_new SELECT * FROM reimbursements;
DROP TABLE reimbursements;
ALTER TABLE reimbursements_new RENAME TO reimbursements;

UPDATE entries SET reimbursement_id = (SELECT req_id FROM reimb_links_0002 l WHERE l.entry_id = entries.entry_id)
	WHERE entry_id IN (SELECT entry_id FROM reimb_links_0002);
DROP TABLE reimb_links_0002;
