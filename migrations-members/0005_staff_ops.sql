-- Staff operations (president only): registering a staff member, giving and taking back
-- roles and tasks, taking someone off the staff, and making them active again. Each one
-- is ONE batch made of the existing write helpers (src/lib/members/writes.js, each with
-- its own write_id), tied together by an operation id the page picks once and sends
-- again unchanged after a lost answer. src/lib/members/ops.js builds the batches.
--
-- Local only for now, like 0001–0004: no live members database exists yet. 0001–0004
-- are unchanged; this file only adds tables.

-- One row per operation that went through. op_id is the page's id: the same id runs
-- once; sent again with the same request it is answered from here, with another
-- request it is refused. Who approved it and why are here too (the president who ran
-- it, a reason code, and for a new registration when the president checked the
-- person's sign-in address). No name, e-mail address or free text.
CREATE TABLE IF NOT EXISTS staff_operations (
	op_id                TEXT PRIMARY KEY CHECK (length(op_id) = 32 AND op_id NOT GLOB '*[^0-9a-f]*'),
	kind                 TEXT NOT NULL CHECK (kind IN ('register', 'grant', 'revoke', 'offboard', 'reactivate')),
	actor                TEXT NOT NULL REFERENCES members(member_id),
	target_member        TEXT NOT NULL REFERENCES members(member_id),
	season               TEXT NOT NULL CHECK (season GLOB '[A-Z][A-Z][0-9][0-9]'),
	reason_code          TEXT NOT NULL CHECK (reason_code IN ('new_staff', 'role_change', 'handover', 'left', 'returning', 'correction')),
	identity_checked_at  TEXT,
	request_hash         TEXT NOT NULL CHECK (length(request_hash) = 64),
	at                   TEXT NOT NULL,
	CHECK ((kind = 'register') = (identity_checked_at IS NOT NULL))
);

-- The write ids of an operation's steps, in order (each also has its audit_log row).
CREATE TABLE IF NOT EXISTS staff_op_steps (
	op_id     TEXT NOT NULL REFERENCES staff_operations(op_id),
	seq       INTEGER NOT NULL CHECK (seq >= 0),
	write_id  TEXT NOT NULL UNIQUE,
	PRIMARY KEY (op_id, seq)
);

-- Checks inside a batch. Each check is an INSERT whose `ok` is
-- CASE WHEN <condition> THEN 1 ELSE 0 END: a false or unknown (NULL) condition breaks
-- the CHECK and the whole batch is rolled back. Never INSERT OR IGNORE here. The rows
-- are deleted again at the end of the same batch, so the table stays empty.
CREATE TABLE IF NOT EXISTS op_guards (
	guard_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	op_id     TEXT NOT NULL,
	step      TEXT NOT NULL,
	ok        INTEGER NOT NULL CHECK (ok = 1)
);
