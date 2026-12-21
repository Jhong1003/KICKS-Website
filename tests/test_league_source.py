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
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "d1"), str(ROOT / "scripts")]
import league_source  # noqa: E402
import apply_renames  # noqa: E402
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


def published(snapshot: dict) -> dict:
    """The snapshot through the Worker's publishOpen, run by node."""
    script = ("import { publishOpen } from './functions/api/league.js';"
              "let s = ''; process.stdin.on('data', (d) => s += d);"
              "process.stdin.on('end', () => process.stdout.write(JSON.stringify(publishOpen(JSON.parse(s)))));")
    out = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(snapshot),
                         capture_output=True, text=True, cwd=ROOT, check=True)
    return json.loads(out.stdout)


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
        """What GET /api/league/public serves: the SQL, then publishOpen (functions/api/league.js)."""
        return published(s2d.read_snapshot(self.db))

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

    def test_a_week_still_being_played_stays_off_the_site_and_an_approved_one_shows(self):
        before = self.snapshot()
        match, scorer = self.play_week_1()
        self.assertEqual(self.snapshot(), before, "no match has ended: nothing of the week shows")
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
        self.db.execute("UPDATE matches SET status = 'played' WHERE week = 2")
        shown = self.snapshot()["matches"]
        self.assertEqual(sum(m["home_score"] is not None for m in shown), 18, "ended matches show before 확정")
        self.assertEqual(sum(bool(m.get("provisional")) for m in shown), 9)
        site = self.build()
        self.assertEqual(sum(m["status"] == "completed" for m in site["matches.json"]), 18)
        self.assertEqual(sum(bool(m.get("provisional")) for m in site["matches.json"]), 9)
        self.db.execute("UPDATE league_weeks SET approved_at = 'x', approved_by = 'x', approved_version = draft_version WHERE week = 2")
        self.db.execute("UPDATE matches SET home_score = 0, away_score = 0 WHERE week = 2")
        site = self.build()
        self.assertEqual(sum(m["status"] == "completed" for m in site["matches.json"]), 18)
        self.assertFalse(any("provisional" in m for m in site["matches.json"]), "confirmed: no mark left")
        self.db.execute("DELETE FROM attendance WHERE week = 2 AND player_id = 'P001'")
        with self.assertRaises(AssertionError):
            self.build()

    def play(self, week, cancelled=()):
        """A whole week approved, every match 0-0; cancelled = positions of the ones called off."""
        ids = [m for m, in self.db.execute("SELECT match_id FROM matches WHERE week = ? ORDER BY sort_order", (week,))]
        for i, match in enumerate(ids):
            off = i in cancelled
            self.db.execute("UPDATE matches SET status = ?, home_score = ?, away_score = ? WHERE match_id = ?",
                            ("cancelled" if off else "played", None if off else 0, None if off else 0, match))
        for i, (player, team) in enumerate(self.db.execute("SELECT player_id, team_id FROM league_rosters ORDER BY sort_order").fetchall()):
            self.db.execute("INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES (?, ?, ?, ?, 6, ?)",
                            (L, week, player, team, week * 100 + i))
        self.db.execute("UPDATE league_weeks SET approved_at = 'x', approved_by = 'x', approved_version = draft_version WHERE week = ?", (week,))

    def test_a_cancelled_match_counts_as_never_planned(self):
        for week in (1, 2, 3):
            self.play(week)
        self.play(4, cancelled=(0,))  # everyone still marked with 6 games, as if cancelled afterwards
        home, away = self.db.execute("SELECT home_team_id, away_team_id FROM matches WHERE status = 'cancelled'").fetchone()
        site = self.build()
        matches = {m["match_id"]: m for m in site["matches.json"]}
        self.assertEqual(sorted(m["status"] for m in matches.values()), ["cancelled"] + ["completed"] * 35)
        self.assertFalse(any("cancelled" in m for m in matches.values()), "no extra field")
        for row in site["league_table.json"]:
            played = 23 if row["team_id"] in (home, away) else 24
            self.assertEqual((row["played"], row["draws"], row["points"], row["participation_rate"]), (played, played, played, 1.0))
        for p in site["player_profiles.json"]:
            section = p["leagues"][0]
            self.assertEqual((section["season_totals"]["weeks_attended"], section["season_totals"]["weeks_played"]), (4, 4))
            self.assertIn("iron_man", section["badges"])
            self.assertIn("champion" if section["current_team_id"] not in (home, away) else "iron_man", section["badges"])
            self.assertEqual(section["weekly_stats"][3]["games"], 5 if section["current_team_id"] in (home, away) else 6)
        self.assertTrue(all((r["weeks_attended"], r["weeks_played"]) == (4, 4) for r in site["player_leaderboard.json"]))

    def test_a_week_cancelled_as_a_whole_is_not_a_week_anyone_missed(self):
        self.play(1)
        self.play(2, cancelled=range(9))
        self.play(3)
        self.play(4, cancelled=range(9))
        site = self.build()
        self.assertEqual({r["week"] for r in site["standings_history.json"]}, {1, 3})
        for p in site["player_profiles.json"]:
            section = p["leagues"][0]
            self.assertEqual((section["season_totals"]["weeks_attended"], section["season_totals"]["weeks_played"]), (2, 2))
            self.assertIn("iron_man", section["badges"])
            self.assertIn("champion", section["badges"], "all level: shared, and the league is finished")

    def test_a_team_with_all_its_matches_cancelled_was_not_absent(self):
        self.play(1)
        off = [i for i, sides in enumerate(self.db.execute("SELECT home_team_id, away_team_id FROM matches WHERE week = 2 ORDER BY sort_order")) if "T1" in sides]
        self.play(2, cancelled=off)
        for p in self.build()["player_profiles.json"]:
            section = p["leagues"][0]
            theirs = section["current_team_id"] == "T1"
            week = section["weekly_stats"][1]
            self.assertEqual((week["games"], week.get("cancelled", False)), (0, True) if theirs else (3, False))
            self.assertEqual((section["season_totals"]["weeks_attended"], section["season_totals"]["weeks_played"]), (1, 1) if theirs else (2, 2))
            self.assertIn("iron_man", section["badges"])

    def test_a_league_with_every_match_cancelled_has_no_champion(self):
        for week in (1, 2, 3, 4):
            self.play(week, cancelled=range(9))
        site = self.build()
        self.assertEqual(site["league_table.json"], [])
        self.assertTrue(all("champion" not in p["leagues"][0]["badges"] for p in site["player_profiles.json"]))

    def test_a_cancellation_in_a_week_nobody_is_marked_in_yet_stays_off(self):
        before = self.snapshot()
        self.db.execute("UPDATE matches SET status = 'cancelled' WHERE week = 2")
        self.assertEqual(self.snapshot(), before)

    def ended_week_1(self):
        """Week 1 played and ended, not confirmed: one timed goal, one player absent."""
        match, scorer = self.play_week_1()
        self.db.execute("UPDATE matches SET status = 'played' WHERE week = 1")
        return match, scorer

    def test_an_ended_match_shows_before_its_week_is_confirmed(self):
        match, scorer = self.ended_week_1()
        site = self.build()
        shown = {m["match_id"]: m for m in site["matches.json"]}
        self.assertEqual((shown[match]["status"], shown[match]["home_score"], shown[match]["away_score"], shown[match]["provisional"]),
                         ("completed", 1, 0, True))
        self.assertEqual(sum(m.get("provisional", False) for m in shown.values()), 9)
        self.assertEqual([(g["scorer_id"], g["elapsed_s"]) for g in site["goal_events.json"]], [(scorer, 320)])
        self.assertEqual(len(site["player_profiles.json"]), 9)
        self.assertEqual(len(self.snapshot()["attendance"]), 9, "the marked week replaces the drawn teams")
        self.assertNotIn("open", self.snapshot(), "nothing else of the open week is served")

    def test_a_match_with_a_problem_waits_and_the_rest_of_the_week_shows(self):
        match, scorer = self.ended_week_1()
        self.db.execute("UPDATE goal_events SET scorer_player_id = NULL")
        shown = {m["match_id"]: m for m in self.snapshot()["matches"]}
        self.assertIsNone(shown[match]["home_score"], "unknown scorer: held back")
        self.assertEqual(sum(m["home_score"] is not None for m in shown.values()), 8)
        self.assertEqual(self.snapshot()["goal_events"], [])
        self.build()  # validates and builds as it is
        self.db.execute("UPDATE goal_events SET scorer_player_id = ?", (scorer,))
        self.db.execute("UPDATE attendance SET games = 0 WHERE player_id = ?", (scorer,))
        self.assertIsNone({m["match_id"]: m for m in self.snapshot()["matches"]}[match]["home_score"], "scorer marked absent: held back")
        self.db.execute("UPDATE attendance SET games = 6 WHERE player_id = ?", (scorer,))
        self.assertEqual({m["match_id"]: m for m in self.snapshot()["matches"]}[match]["home_score"], 1)

    def test_a_provisional_result_may_go_a_confirmed_one_may_not(self):
        match, _ = self.ended_week_1()
        published = self.build()["matches.json"]
        self.db.execute("UPDATE matches SET status = 'scheduled' WHERE match_id = ?", (match,))  # 리셋
        tabs = ud.prepare_sheets(s2d.sheets_from_snapshot(self.snapshot()))
        self.assertEqual(league_source.lost_results(tabs["matches"], published), [])
        confirmed = [{k: v for k, v in m.items() if k != "provisional"} for m in published]
        self.assertEqual(league_source.lost_results(tabs["matches"], confirmed), [match])

    def test_a_team_move_nobody_listed_keeps_the_week_off_instead_of_stopping_updates(self):
        match, _ = self.play_week_1()
        self.approve(match)
        roster = self.db.execute("SELECT player_id, team_id FROM league_rosters ORDER BY sort_order").fetchall()
        for i, (player, team) in enumerate(roster):
            moved = "T2" if (i == 0 and team != "T2") else ("T3" if i == 0 else team)
            self.db.execute("INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES (?, 2, ?, ?, 6, ?)", (L, player, moved, 100 + i))
        self.db.execute("UPDATE matches SET status = 'played' WHERE week = 2")
        site = self.build()  # validates: the week isn't published, so nothing refuses it
        self.assertFalse(any(m.get("provisional") for m in site["matches.json"]))
        self.db.execute("UPDATE attendance SET team_id = ? WHERE week = 2 AND player_id = ?", (roster[0][1], roster[0][0]))
        self.assertEqual(sum(bool(m.get("provisional")) for m in self.build()["matches.json"]), 9)

    def test_a_week_shown_before_confirmation_is_not_checked_for_missing_players(self):
        match, _ = self.play_week_1()
        self.approve(match)
        roster = self.db.execute("SELECT player_id, team_id FROM league_rosters ORDER BY sort_order").fetchall()
        for i, (player, team) in enumerate(roster[1:]):  # the first one isn't marked yet
            self.db.execute("INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES (?, 2, ?, ?, 6, ?)", (L, player, team, 100 + i))
        self.db.execute("UPDATE matches SET status = 'played' WHERE week = 2")
        self.assertEqual(sum(m["status"] == "completed" for m in self.build()["matches.json"]), 18)
        self.db.execute("UPDATE league_weeks SET approved_at = 'x', approved_by = 'x', approved_version = draft_version WHERE week = 2")
        self.db.execute("UPDATE matches SET home_score = 0, away_score = 0 WHERE week = 2")
        with self.assertRaises(AssertionError, msg="confirmed: the missing row is an error again"):
            self.build()

    def test_records_without_a_whole_week_are_refused(self):
        tabs = s2d.sheets_from_snapshot(self.snapshot())
        tabs["matches"] = tabs["matches"][tabs["matches"]["week"] != 3].reset_index(drop=True)
        errors, _ = vd.run_all_checks(ud.prepare_sheets(tabs), True, joins_at_first_row=True)
        self.assertEqual(errors, [f"[{L}] matches: 3주차 경기가 하나도 없습니다"])

    def test_a_scheduled_week_left_out_of_the_records_is_refused(self):
        tabs = s2d.sheets_from_snapshot(self.snapshot())
        check = lambda: vd.run_all_checks(ud.prepare_sheets({k: v.copy() for k, v in tabs.items()}), True, joins_at_first_row=True)[0]  # noqa: E731
        self.assertEqual(check(), [])
        with mock.patch.dict(ud.LEAGUE_WEEK_DATES, {(L, 5): "2099-01-05"}):
            self.assertEqual(check(), [f"[{L}] matches: 5주차 경기가 하나도 없습니다"], "four weeks entered, five on the calendar")
        with mock.patch.dict(ud.LEAGUE_WEEK_DATES, {("ZZ99-L2", 5): "2099-02-05"}):
            self.assertEqual(check(), [], "a later league not entered yet is no problem")

    def test_a_week_number_that_is_not_whole_does_not_stand_in_for_the_week(self):
        tabs = s2d.sheets_from_snapshot(self.snapshot())
        tabs["matches"]["week"] = tabs["matches"]["week"].astype(float).replace(3.0, 3.5)
        errors, _ = vd.check_matches_per_week(ud.prepare_sheets(tabs)["matches"], [L])
        self.assertEqual(errors, [f"[{L}] matches: 3주차 경기가 하나도 없습니다"])

    def test_a_league_with_teams_but_no_matches_is_refused(self):
        tabs = s2d.sheets_from_snapshot(self.snapshot())
        tabs["matches"] = tabs["matches"].iloc[0:0]
        errors, _ = vd.run_all_checks(ud.prepare_sheets(tabs), True, joins_at_first_row=True)
        self.assertIn(f"[{L}] matches: 팀은 있는데 경기가 하나도 없습니다", errors)

    def test_a_published_result_may_change_but_not_disappear(self):
        match, _ = self.play_week_1()
        tabs = lambda: s2d.sheets_from_snapshot(self.snapshot())["matches"]  # noqa: E731
        published = [{"match_id": match, "status": "completed"}]
        self.assertEqual(league_source.lost_results(tabs(), published), [match])
        self.approve(match)
        self.assertEqual(league_source.lost_results(tabs(), published), [])


    def test_a_match_cancelled_after_it_was_shown_is_not_a_lost_result(self):
        match, _ = self.play_week_1()
        self.approve(match)
        self.db.execute("UPDATE goal_events SET voided_at = 'x'")
        self.db.execute("UPDATE matches SET status = 'cancelled', home_score = NULL, away_score = NULL WHERE match_id = ?", (match,))
        tab = s2d.sheets_from_snapshot(self.snapshot())["matches"]
        self.assertEqual(league_source.lost_results(tab, [{"match_id": match, "status": "completed"}]), [])
        self.build()

    def test_a_goal_just_after_full_time_by_the_clock_is_allowed_a_typed_one_is_not(self):
        match, _ = self.play_week_1()
        self.approve(match)
        self.db.execute("UPDATE goal_events SET minute = 13, elapsed_s = 725")
        self.build()
        for minute, seconds in ((13, None), (16, 950)):
            self.db.execute("UPDATE goal_events SET minute = ?, elapsed_s = ?", (minute, seconds))
            tabs = ud.prepare_sheets(s2d.sheets_from_snapshot(self.snapshot()))
            errors, _ = vd.check_goal_events(tabs["matches"], tabs["player_stats"], tabs["goal_events"])
            self.assertEqual(len(errors), 1)

    def test_a_corrected_name_keeps_the_players_page(self):
        match, _ = self.play_week_1()
        self.approve(match)
        before = {p["player_id"]: p for p in self.build()["player_profiles.json"]}
        self.db.execute("UPDATE players SET name = '고친이름' WHERE player_id = 'P001'")
        after = self.build()
        player = next(p for p in after["player_profiles.json"] if p["player_id"] == "P001")
        self.assertEqual((player["name"], player["id"]), ("고친이름", before["P001"]["id"]))
        self.assertIn(before["P001"]["id"], [r["id"] for r in after["player_leaderboard.json"] if r["player_id"] == "P001"])


class Renames(unittest.TestCase):
    def test_hand_typed_files_follow_a_corrected_name_and_nothing_else_changes(self):
        site = [{"player_id": "P001", "name": "가"}, {"player_id": "P002", "name": "나"}, {"player_id": "P003", "name": "다"}]
        now = [{"player_id": "P001", "name": "나"}, {"player_id": "P002", "name": "가"}, {"player_id": "P003", "name": "다"}, {"player_id": "P004", "name": "새"}]
        names = apply_renames.renamed(site, now)
        self.assertEqual(names, {"가": "나", "나": "가"})
        text = '{ "captain": "가",\n\t"winners": ["나", "가", "다", "가나"], "to": "가", "motto": "나", "가": 1, "_readme": "[\\"가\\"]" }\n'
        self.assertEqual(apply_renames.replace_names(text, names),
                         '{ "captain": "나",\n\t"winners": ["가", "나", "다", "가나"], "to": "가", "motto": "나", "가": 1, "_readme": "[\\"가\\"]" }\n')
        self.assertEqual(apply_renames.replace_names(text, {}), text)

    def test_every_listed_file_is_there(self):
        for file in apply_renames.FILES:
            json.loads((ROOT / file).read_text(encoding="utf-8"))

    def test_a_new_player_with_someones_old_name_gets_a_page_of_their_own(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(ud, "DATA_DIR", Path(tmp)):
            old = ud._player_slug("가")
            (Path(tmp) / "player_profiles.json").write_text(json.dumps([{"player_id": "P001", "id": old}]))
            slugs = ud._player_slugs(pd.DataFrame({"player_id": ["P001", "P002", "P003"], "player": ["나", "가", "다"]}))
            self.assertEqual(slugs["P001"], old)
            self.assertNotEqual(slugs["P002"], old)
            self.assertEqual(slugs["P003"], ud._player_slug("다"))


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
