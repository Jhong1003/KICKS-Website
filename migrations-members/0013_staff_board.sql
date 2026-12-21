-- The staff page (/staff/, step 1): each role's work list, the notes on it, the role's
-- handover note and the club's shared links. Rules: src/lib/staff/board.js. A role here is
-- a role code of role_grants (H, V, MD, TR, TD, PR, CL, MM); the work belongs to the role,
-- not to a person or a semester, so whoever holds the role next keeps it. Every write
-- re-checks, inside its own statement, that the person still holds that role or H this
-- semester (board.js `holds`). Earlier files are unchanged; this one only adds tables.

-- Kinds of work inside a role (구분). Named by the role or the president; renamed by the
-- president only. A task with no area is shown under 기타.
CREATE TABLE IF NOT EXISTS staff_areas (
	area_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	role        TEXT NOT NULL CHECK (role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	name        TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 30 AND name = trim(name)),
	created_at  TEXT NOT NULL,
	created_by  TEXT NOT NULL,              -- member_id, or 'setup'
	UNIQUE (role, name)
);

-- One task. `client_id` is the page's id for the add (the same id again = the same task, so
-- a lost answer never makes two). `rev` goes up with every change; edits name the rev they
-- saw. A repeating task, once done, has its next round in the row whose spawned_from points
-- at it (one live next round at most). Deleting only marks it.
CREATE TABLE IF NOT EXISTS staff_tasks (
	task_id       INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id     TEXT UNIQUE CHECK (client_id IS NULL OR (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*')),
	role          TEXT NOT NULL CHECK (role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	area_id       INTEGER REFERENCES staff_areas(area_id),
	title         TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 80 AND title = trim(title)),
	due           TEXT NOT NULL CHECK (due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	repeat        TEXT CHECK (repeat IS NULL OR repeat IN ('week', 'month', 'semester')),
	status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
	created_at    TEXT NOT NULL,
	created_by    TEXT NOT NULL,
	done_at       TEXT,
	done_by       TEXT,
	spawned_from  INTEGER REFERENCES staff_tasks(task_id),
	deleted_at    TEXT,
	deleted_by    TEXT,
	rev           INTEGER NOT NULL DEFAULT 0,
	write_id      TEXT,
	add_key       TEXT CHECK (add_key IS NULL OR (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*')),
	CHECK ((status = 'done') = (done_at IS NOT NULL AND done_by IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS staff_tasks_role ON staff_tasks(role, status);
CREATE UNIQUE INDEX IF NOT EXISTS staff_tasks_next ON staff_tasks(spawned_from) WHERE spawned_from IS NOT NULL AND deleted_at IS NULL;

-- Notes on a task (어떻게 할지, 기억할 것). Edited or removed by whoever wrote it or the president,
-- on top of the `rev` the page showed. `add_key` (here and on tasks) is the SHA-256 of the add
-- request as first sent (who, and what): a resend with the same client_id must match it.
CREATE TABLE IF NOT EXISTS staff_task_notes (
	note_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id   TEXT UNIQUE CHECK (client_id IS NULL OR (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*')),
	task_id     INTEGER NOT NULL REFERENCES staff_tasks(task_id),
	body        TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 500 AND body = trim(body)),
	by_member   TEXT NOT NULL,
	at          TEXT NOT NULL,
	edited_at   TEXT,
	deleted_at  TEXT,
	deleted_by  TEXT,
	rev         INTEGER NOT NULL DEFAULT 0,
	add_key     TEXT CHECK (add_key IS NULL OR (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'))
);
CREATE INDEX IF NOT EXISTS staff_task_notes_task ON staff_task_notes(task_id);

-- Each role's handover note: what the role does, links it uses, who to reach. JSON arrays
-- of short strings, checked by board.js. Kept for whoever has the role next.
CREATE TABLE IF NOT EXISTS staff_handover (
	role        TEXT PRIMARY KEY CHECK (role IN ('H', 'V', 'MD', 'TR', 'TD', 'PR', 'CL', 'MM')),
	what        TEXT NOT NULL CHECK (length(what) <= 2000),
	links       TEXT NOT NULL CHECK (json_valid(links) AND json_type(links) = 'array'),
	contacts    TEXT NOT NULL CHECK (json_valid(contacts) AND json_type(contacts) = 'array'),
	rev         INTEGER NOT NULL DEFAULT 1,
	updated_at  TEXT NOT NULL,
	updated_by  TEXT NOT NULL
);

-- The club's shared links shown on every role tab (로고 원본 …), one row; the president edits them.
CREATE TABLE IF NOT EXISTS staff_club_links (
	id          INTEGER PRIMARY KEY CHECK (id = 1),
	links       TEXT NOT NULL CHECK (json_valid(links) AND json_type(links) = 'array'),
	rev         INTEGER NOT NULL DEFAULT 1,
	updated_at  TEXT NOT NULL,
	updated_by  TEXT NOT NULL
);

-- What happened to tasks, for the four-week trial's numbers (done on time, roles that tick
-- their own work, work the president did for another role, late tasks). Counted, never
-- typed: `for_other` = the person did not hold the task's role then. Ids and codes only.
CREATE TABLE IF NOT EXISTS staff_task_log (
	log_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id    INTEGER NOT NULL REFERENCES staff_tasks(task_id),
	kind       TEXT NOT NULL CHECK (kind IN ('add', 'done', 'reopen', 'edit', 'delete')),
	role       TEXT NOT NULL,
	by_member  TEXT NOT NULL,
	for_other  INTEGER NOT NULL CHECK (for_other IN (0, 1)),
	at         TEXT NOT NULL,
	write_id   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_task_log_at ON staff_task_log(at);

-- The kinds of work each role starts with (the club's role list, 2026-12).
INSERT OR IGNORE INTO staff_areas (role, name, created_at, created_by) VALUES
	('H', '운영진 회의·안건', '2026-12-21T00:00:00Z', 'setup'),
	('H', '운영진 할 일 확인', '2026-12-21T00:00:00Z', 'setup'),
	('H', '웹사이트 관리', '2026-12-21T00:00:00Z', 'setup'),
	('H', 'PR 매니저 관리', '2026-12-21T00:00:00Z', 'setup'),
	('H', '사진 보정', '2026-12-21T00:00:00Z', 'setup'),
	('V', '필드 예약', '2026-12-21T00:00:00Z', 'setup'),
	('V', 'Club 매니저 관리', '2026-12-21T00:00:00Z', 'setup'),
	('MD', '주차별 경기 기록 확정', '2026-12-21T00:00:00Z', 'setup'),
	('MD', '오픈필드 운영', '2026-12-21T00:00:00Z', 'setup'),
	('MD', 'Match 매니저 일 나누기', '2026-12-21T00:00:00Z', 'setup'),
	('MD', '다른 팀과 경기 조율', '2026-12-21T00:00:00Z', 'setup'),
	('TR', '재무제표', '2026-12-21T00:00:00Z', 'setup'),
	('TR', '회비 확인', '2026-12-21T00:00:00Z', 'setup'),
	('TR', 'SORF 지원', '2026-12-21T00:00:00Z', 'setup'),
	('TR', '행사·펀드레이징 예산', '2026-12-21T00:00:00Z', 'setup'),
	('TR', '필드 예약비', '2026-12-21T00:00:00Z', 'setup'),
	('PR', '포스트', '2026-12-21T00:00:00Z', 'setup'),
	('PR', 'SNS', '2026-12-21T00:00:00Z', 'setup'),
	('PR', '홍보', '2026-12-21T00:00:00Z', 'setup'),
	('PR', '멤버 문의 응대', '2026-12-21T00:00:00Z', 'setup'),
	('CL', '행사', '2026-12-21T00:00:00Z', 'setup'),
	('CL', '스폰서', '2026-12-21T00:00:00Z', 'setup'),
	('CL', '펀드레이징', '2026-12-21T00:00:00Z', 'setup'),
	('CL', '멤버 혜택', '2026-12-21T00:00:00Z', 'setup'),
	('MM', '경기·리그', '2026-12-21T00:00:00Z', 'setup'),
	('MM', '출결·기록', '2026-12-21T00:00:00Z', 'setup'),
	('MM', '장비', '2026-12-21T00:00:00Z', 'setup'),
	('MM', '경기 사진', '2026-12-21T00:00:00Z', 'setup');
