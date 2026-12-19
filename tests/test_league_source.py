"""Run: python3 -m unittest discover -s tests -p 'test_*.py'. No network.

The league records read from the kicks-league database, from a new league being set up
to its first approved week: the same validation and build the Sheet's records get.
Made-up league and people."""
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "d1"), str(ROOT / "scripts")]
import league_source  # noqa: E402
import new_league  # noqa: E402
import roundtrip_check as rc  # noqa: E402
import sheet_to_d1 as s2d  # noqa: E402
import update_data as ud  # noqa: E402
import validate_data as vd  # noqa: E402

L = "ZZ99-L1"
NAMES = {t: [f"{t}선수{i}" for i in range(1, 4)] for t in ("T1", "T2", "T3")}
SPEC = {"league": L, "season": "ZZ99", "number": 1, "weeks": 4, "rounds_per_week": 3,
        "teams": [{"id": t, "name": f"팀{t}", "color": "#336699", "players": NAMES[t]} for t in NAMES],
        "new_players": [n for names in NAMES.values() for n in names]}


class LeagueFromD1(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys = ON")
        for migration in s2d.MIGRATIONS:
            self.db.executescript(migration.read_text())
        sql, self.summary = new_league.build_sql(SPEC, [])
        self.db.executescript(sql)
        dates = mock.patch.dict(ud.LEAGUE_WEEK_DATES, {(L, w): f"2099-01-0{w}" for w in range(1, 5)})
        dates.start()
        self.addCleanup(dates.stop)

    def snapshot(self):
        return s2d.read_snapshot(self.db)

    def build(self):
        """Validate as the workflow does, then build; the site's files as {name: data}."""
        tabs = s2d.sheets_from_snapshot(league_source.check_shape(self.snapshot()))
        sheets = ud.prepare_sheets({k: v.copy() for k, v in tabs.items()})
        errors, _ = vd.run_all_checks(sheets, True, joins_at_first_row=True)
        self.assertEqual(errors, [])
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(ud, "DATA_DIR", ud.DATA_DIR), contextlib.redirect_stdout(io.StringIO()):
            rc.run_pipeline(tabs, Path(tmp) / "out")
            return {n: json.loads((Path(tmp) / "out" / n).read_text()) for n in rc.OUTPUTS}

    def play_week_1(self):
        players = self.db.execute("SELECT player_id, team_id FROM league_rosters ORDER BY sort_order").fetchall()
        for i, (player, team) in enumerate(players):
            self.db.execute("INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES (?, 1, ?, ?, ?, ?)",
                            (L, player, team, 0 if i == 8 else 6, i))
        match, home = self.db.execute("SELECT match_id, home_team_id FROM matches WHERE week = 1 ORDER BY sort_order").fetchone()
        scorer = next(p for p, t in players if t == home)
        self.db.execute("INSERT INTO goal_events (client_id, match_id, for_team_id, minute, elapsed_s, scorer_player_id, own_goal, sort_order) "
                        "VALUES ('goal-0001', ?, ?, 6, 320, ?, 0, 0)", (match, home, scorer))
        return match, scorer

    def approve(self, match):
        self.db.execute("UPDATE matches SET status = 'played', home_score = (match_id = ?), away_score = 0 WHERE week = 1", (match,))
        self.db.execute("UPDATE league_weeks SET approved_at = 'x', approved_by = 'x', approved_version = draft_version WHERE week = 1")

    def test_before_kickoff_the_drawn_teams_show_and_nothing_is_scored(self):
        site = self.build()
        self.assertEqual(len(site["player_profiles.json"]), 9)
        self.assertTrue(all(p["leagues"][0]["league"] == L for p in site["player_profiles.json"]))
        self.assertFalse(site["leagues.json"][0]["started"])
        self.assertTrue(all(m["status"] == "scheduled" for m in site["matches.json"]))

    def test_an_unapproved_week_stays_off_the_site_and_an_approved_one_shows(self):
        before = self.snapshot()
        match, scorer = self.play_week_1()
        self.assertEqual(self.snapshot(), before)
        self.approve(match)
        site = self.build()
        done = [m for m in site["matches.json"] if m["status"] == "completed"]
        self.assertEqual(len(done), 9)
        self.assertEqual([(g["scorer_id"], g["elapsed_s"]) for g in site["goal_events.json"]], [(scorer, 320)])
        rows = [a for a in self.snapshot()["attendance"]]
        self.assertEqual(len(rows), 9, "the real week replaces the drawn teams")
        self.assertTrue(all(p["status"] == "active" for p in self.snapshot()["players"]), "new players have played")

    def test_a_player_who_joins_in_week_2_does_not_block_updates_but_a_missing_week_does(self):
        match, _ = self.play_week_1()
        self.approve(match)
        self.db.execute("INSERT INTO players (player_id, name, status, joined_week, sort_order) VALUES ('P900', '돌아온선수', 'active', 1, 900)")
        for i, (player, team) in enumerate(self.db.execute("SELECT player_id, team_id FROM league_rosters").fetchall() + [("P900", "T1")]):
            self.db.execute("INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES (?, 2, ?, ?, 6, ?)", (L, player, team, 100 + i))
        self.db.execute("UPDATE matches SET status = 'played', home_score = 0, away_score = 0 WHERE week = 2")
        self.assertEqual(sum(m["home_score"] is not None for m in self.snapshot()["matches"]), 9, "no score before the week is approved")
        self.db.execute("UPDATE league_weeks SET approved_at = 'x', approved_by = 'x', approved_version = draft_version WHERE week = 2")
        self.assertEqual(sum(m["status"] == "completed" for m in self.build()["matches.json"]), 18)
        self.db.execute("DELETE FROM attendance WHERE week = 2 AND player_id = 'P001'")
        with self.assertRaises(AssertionError):
            self.build()

    def test_a_published_result_may_change_but_not_disappear(self):
        match, _ = self.play_week_1()
        tabs = lambda: s2d.sheets_from_snapshot(self.snapshot())["matches"]  # noqa: E731
        published = [{"match_id": match, "status": "completed"}]
        self.assertEqual(league_source.lost_results(tabs(), published), [match])
        self.approve(match)
        self.assertEqual(league_source.lost_results(tabs(), published), [])


class Source(unittest.TestCase):
    def test_records_older_than_the_site_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(league_source, "VERSION_PATH", Path(tmp) / "v.json"):
            self.assertIsNone(league_source.older_than_published({"published_version": 0}))
            league_source.save_version({"published_version": 3})
            self.assertIsNone(league_source.older_than_published({"published_version": 3}))
            self.assertIsNone(league_source.older_than_published({"published_version": 4}))
            self.assertTrue(league_source.older_than_published({"published_version": 2}))
            self.assertTrue(league_source.older_than_published({}))

    def test_a_fixture_plan_with_an_empty_week_is_refused(self):
        plan = {"1": [["T1", "T2"]], "2": [["T1", "T2"]], "4": [["T1", "T2"]]}
        with self.assertRaises(SystemExit):
            new_league.build_sql({**SPEC, "fixtures": plan}, [])

    def test_an_empty_or_half_answer_stops_the_run(self):
        full = {t: [1] for t in league_source.TABLES}
        self.assertEqual(league_source.check_shape(full), full)
        for bad in (None, [], {}, {**full, "matches": []}, {**full, "players": None}, {"unavailable": True}):
            with self.assertRaises(SystemExit):
                league_source.check_shape(bad)

    def test_the_source_is_one_of_two(self):
        for value, ok in (("d1", True), ("sheet", True), ("D2", False)):
            with mock.patch.dict(os.environ, {"LEAGUE_SOURCE": value}):
                if ok:
                    self.assertEqual(league_source.source(), value)
                else:
                    self.assertRaises(SystemExit, league_source.source)


class RestoreOrder(unittest.TestCase):
    def test_an_export_is_put_in_an_order_d1_can_load(self):
        sys.path.insert(0, str(ROOT / "scripts" / "backup"))
        import restore_order
        export = """PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE teams (id TEXT PRIMARY KEY, captain TEXT REFERENCES players(id));
INSERT INTO "teams" ("id","captain") VALUES('T1','a;
b');
CREATE TABLE players (id TEXT PRIMARY KEY);
INSERT INTO "players" ("id") VALUES('a;
b');
CREATE INDEX by_captain ON teams (captain);
"""
        parts = restore_order.ordered(export)
        self.assertEqual([p.split("(")[0].split()[:3][-1].strip('"') for p in parts[1:]], ["teams", "players", "players", "teams", "by_captain"])
        self.assertEqual(sorted(parts), sorted(restore_order.statements(export)))
        self.assertEqual(restore_order.check(parts), 2)
        with self.assertRaises(ValueError):
            restore_order.ordered("DROP TABLE teams;\n")


if __name__ == "__main__":
    unittest.main()
