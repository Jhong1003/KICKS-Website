-- Evaluation and contact records removed after their retention date (§9: selection end
-- + 6 months), while the application itself stays (an accepted one is kept longer). One
-- row per application whose records went: the id, when and by whom, nothing else, so the
-- list can be kept with the encrypted backups and applied again after a restore
-- (reapplyRecordDeletions in src/lib/application/intake.js). Selection records (proposal,
-- final decision, answer) stay; the application's evaluator and contact tasks
-- (assignments with scope 'app:<id>') go with the records.
--
-- Local only for now, like 0001–0007: no live members database exists yet. 0006 is kept
-- for the receipt e-mail. Earlier files are unchanged; this one only adds a table and
-- triggers.
CREATE TABLE IF NOT EXISTS record_deletions (
	submission_id  TEXT PRIMARY KEY CHECK (length(submission_id) = 32 AND submission_id NOT GLOB '*[^0-9a-f]*'),
	done_at        TEXT NOT NULL,
	done_by        TEXT NOT NULL,
	write_id       TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS record_deletions_kept BEFORE UPDATE ON record_deletions
BEGIN SELECT RAISE(ABORT, 'record_deletions: kept as they were'); END;
CREATE TRIGGER IF NOT EXISTS record_deletions_not_removed BEFORE DELETE ON record_deletions
BEGIN SELECT RAISE(ABORT, 'record_deletions: kept as they were'); END;

-- Once an application's records are gone, none come back: no new evaluation, contact
-- record or evaluator task for it. The pages check first and answer "records_deleted";
-- these stop a write that was already past that check.
CREATE TRIGGER IF NOT EXISTS record_deletions_no_evaluation BEFORE INSERT ON evaluations
WHEN EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = NEW.submission_id)
BEGIN SELECT RAISE(ABORT, 'records_deleted'); END;
CREATE TRIGGER IF NOT EXISTS record_deletions_no_contact BEFORE INSERT ON contact_log
WHEN EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = NEW.submission_id)
BEGIN SELECT RAISE(ABORT, 'records_deleted'); END;
CREATE TRIGGER IF NOT EXISTS record_deletions_no_evaluator BEFORE INSERT ON assignments
WHEN NEW.kind IN ('evaluator', 'contact') AND NEW.scope GLOB 'app:*'
  AND EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = substr(NEW.scope, 5))
BEGIN SELECT RAISE(ABORT, 'records_deleted'); END;
