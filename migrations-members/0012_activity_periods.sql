-- The day a semester's activity ended, set once by the president: accepted applications
-- of that semester are kept until a year after it (the privacy notice: "합격한 지원서는
-- 활동이 끝나고 1년 뒤 삭제"). Each application belongs to one semester's recruiting, so the
-- semester's activity ending is the end of the activity it was accepted for; someone who
-- carries on applies again for the next semester. Like selection_periods (0004): one row
-- per semester, a date only, never changed or removed. Nothing here is deleted with an
-- application. Earlier files are unchanged; this one only adds a table and two triggers.
CREATE TABLE IF NOT EXISTS activity_periods (
	season             TEXT PRIMARY KEY REFERENCES recruitment_settings(season),
	activity_ended_on  TEXT NOT NULL CHECK (activity_ended_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
	set_at             TEXT NOT NULL,
	set_by             TEXT NOT NULL,
	write_id           TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS activity_periods_kept BEFORE UPDATE ON activity_periods
BEGIN
	SELECT RAISE(ABORT, 'the activity end date is set once');
END;
CREATE TRIGGER IF NOT EXISTS activity_periods_not_removed BEFORE DELETE ON activity_periods
BEGIN
	SELECT RAISE(ABORT, 'the activity end date is set once');
END;
