-- The staff page, stage 2 continued: 확정 사항. The list itself is drawn from what is already
-- kept (meeting decisions, closed polls); this table holds only what the president writes in by
-- hand ("+ 직접 적기": something settled outside a meeting, e.g. in the group chat). Rules:
-- src/lib/staff/board.js (addSettled, deleteSettled). Earlier files are unchanged.
CREATE TABLE IF NOT EXISTS staff_settled (
	settled_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	add_key     TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'),
	settled_on  TEXT NOT NULL CHECK (settled_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	body        TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 80 AND body = trim(body)),
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,
	deleted_at  TEXT,
	deleted_by  TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	write_id    TEXT NOT NULL,
	CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);
CREATE INDEX IF NOT EXISTS staff_settled_on ON staff_settled(settled_on);
