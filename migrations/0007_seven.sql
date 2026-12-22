-- Idempotent on kicks-visits, including after first-use initialization. No player input history retained.
CREATE TABLE IF NOT EXISTS seven_runs (
 id TEXT PRIMARY KEY, player TEXT NOT NULL, name TEXT NOT NULL, seed INTEGER NOT NULL,
 started INTEGER NOT NULL, updated INTEGER NOT NULL, cleared INTEGER NOT NULL DEFAULT 0,
 tries INTEGER NOT NULL DEFAULT 0, ticks INTEGER NOT NULL DEFAULT 0,
 prior INTEGER NOT NULL DEFAULT -1, special INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS seven_starts ON seven_runs(player, started);
CREATE INDEX IF NOT EXISTS seven_expiry ON seven_runs(updated);
CREATE TABLE IF NOT EXISTS seven_scores (
 name TEXT PRIMARY KEY COLLATE NOCASE, cleared INTEGER NOT NULL, tries INTEGER NOT NULL,
 ticks INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS seven_order ON seven_scores(cleared DESC, tries, ticks, updated, name);
-- Persist each verified checkpoint atomically, including the first failed attempt.
CREATE TRIGGER IF NOT EXISTS seven_best AFTER UPDATE OF tries ON seven_runs
WHEN NEW.tries = OLD.tries + 1
BEGIN
 INSERT INTO seven_scores(name, cleared, tries, ticks, updated)
 VALUES(NEW.name, NEW.cleared, NEW.tries, NEW.ticks, NEW.updated)
 ON CONFLICT(name) DO UPDATE SET name=excluded.name, cleared=excluded.cleared,
 tries=excluded.tries, ticks=excluded.ticks, updated=excluded.updated
 WHERE excluded.cleared > seven_scores.cleared OR
 (excluded.cleared = seven_scores.cleared AND
 (excluded.tries, excluded.ticks) < (seven_scores.tries, seven_scores.ticks));
END;
