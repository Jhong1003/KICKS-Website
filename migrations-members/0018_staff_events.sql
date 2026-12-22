-- The staff page, stage 2 continued: 행사. A template lists each role's tasks for an event,
-- each due some days before (or after) the event's day; the president picks one, names the
-- event and its day, and every task is made in one batch (staff_tasks.event_id). Rules:
-- src/lib/staff/board.js (saveTemplate, deleteTemplate, addEvent). Earlier files are unchanged.
CREATE TABLE IF NOT EXISTS staff_event_templates (
	template_id  INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id    TEXT UNIQUE CHECK (client_id IS NULL OR (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*')),
	add_key      TEXT CHECK (add_key IS NULL OR (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*')),
	name         TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 30 AND name = trim(name)),
	-- [[role, title, days]]: days before the event (negative = after), checked in board.js.
	items        TEXT NOT NULL CHECK (json_valid(items) AND json_type(items) = 'array' AND json_array_length(items) BETWEEN 1 AND 20),
	created_at   TEXT NOT NULL,
	created_by   TEXT NOT NULL,
	deleted_at   TEXT,
	deleted_by   TEXT,
	rev          INTEGER NOT NULL DEFAULT 0,
	write_id     TEXT,
	CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);
CREATE TABLE IF NOT EXISTS staff_events (
	event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
	client_id    TEXT NOT NULL UNIQUE CHECK (length(client_id) = 32 AND client_id NOT GLOB '*[^0-9a-f]*'),
	add_key      TEXT NOT NULL CHECK (length(add_key) = 64 AND add_key NOT GLOB '*[^0-9a-f]*'),
	template_id  INTEGER NOT NULL REFERENCES staff_event_templates(template_id),
	name         TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 30 AND name = trim(name)),
	held_on      TEXT NOT NULL CHECK (held_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	created_at   TEXT NOT NULL,
	created_by   TEXT NOT NULL,
	write_id     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_events_on ON staff_events(held_on);

-- The event a task was made for.
ALTER TABLE staff_tasks ADD COLUMN event_id INTEGER REFERENCES staff_events(event_id);
CREATE INDEX IF NOT EXISTS staff_tasks_event ON staff_tasks(event_id) WHERE event_id IS NOT NULL;

-- The three templates the club starts with (the president changes them on the page).
INSERT INTO staff_event_templates (name, items, created_at, created_by)
SELECT '개강 행사', '[["V","필드 예약하기",21],["CL","장소·음식 정하기",14],["TR","행사 예산 확인",14],["PR","행사 포스터 올리기",10],["H","당일 역할 나누기",3],["MM","장비 챙기기",1],["PR","행사 사진 올리기",-2]]', '2026-12-22T00:00:00Z', 'setup'
WHERE NOT EXISTS (SELECT 1 FROM staff_event_templates);
INSERT INTO staff_event_templates (name, items, created_at, created_by)
SELECT '리그 주간', '[["V","필드 예약 확인",7],["MD","대진표 확정",5],["MM","경기 공지 올리기",2],["MM","출결·기록 마치기",-1],["PR","경기 사진 올리기",-2]]', '2026-12-22T00:00:00Z', 'setup'
WHERE (SELECT count(*) FROM staff_event_templates) = 1;
INSERT INTO staff_event_templates (name, items, created_at, created_by)
SELECT '종강 시상식', '[["CL","장소 예약",21],["TR","트로피·상품 예산",14],["H","수상자 확정",7],["PR","시상 영상 만들기",3]]', '2026-12-22T00:00:00Z', 'setup'
WHERE (SELECT count(*) FROM staff_event_templates) = 2;
