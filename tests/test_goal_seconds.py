"""Run: python3 -m unittest discover -s tests -p 'test_*.py'. No network.

Goal times to the second (`elapsed_s`, from the admin page's match clock
in D1) going through `build_goal_events`: kept when there, left out when not
(so the Sheet era's goal_events.json is unchanged), and used to order goals
that share a minute, which is what the goal roles replay depends on."""
from pathlib import Path
import sys
import unittest

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from update_data import build_goal_events  # noqa: E402

MATCH = "ZZ-L1-W01-M01"
PLAYERS = pd.DataFrame([dict(player="A", player_id="P1"), dict(player="B", player_id="P2")])
STATS = pd.DataFrame([
    dict(league="ZZ-L1", week=1, player_id="P1", team_id="T1"),
    dict(league="ZZ-L1", week=1, player_id="P2", team_id="T2"),
])
MATCHES = pd.DataFrame([dict(match_id=MATCH, home_team_id="T1", away_team_id="T2", home_score=1, away_score=1)])


def events(rows, seconds=True):
    frame = pd.DataFrame(rows)
    if not seconds:
        frame = frame.drop(columns=["elapsed_s"])
    return frame


class GoalSecondsTests(unittest.TestCase):
    def test_seconds_are_kept_and_order_goals_inside_one_minute(self):
        # B's goal at 5'50" was entered first, A's at 5'10" second: both minute 6.
        rows = build_goal_events(events([
            dict(match_id=MATCH, scorer="B", assist=None, own_goal=None, minute=6, elapsed_s=350),
            dict(match_id=MATCH, scorer="A", assist=None, own_goal=None, minute=6, elapsed_s=310),
        ]), STATS, MATCHES, PLAYERS)
        self.assertEqual([(r["scorer_id"], r["elapsed_s"]) for r in rows], [("P1", 310), ("P2", 350)])
        # Replayed in that order: A opened, B equalised.
        self.assertEqual([r["roles"] for r in rows], [["opener"], ["equalizer"]])

    def test_no_seconds_column_means_no_elapsed_s_key(self):
        rows = build_goal_events(events([
            dict(match_id=MATCH, scorer="A", assist=None, own_goal=None, minute=3, elapsed_s=None),
        ], seconds=False), STATS, MATCHES, PLAYERS)
        self.assertNotIn("elapsed_s", rows[0])

    def test_a_goal_without_seconds_next_to_timed_ones_has_no_key(self):
        rows = build_goal_events(events([
            dict(match_id=MATCH, scorer="A", assist=None, own_goal=None, minute=3, elapsed_s=None),
            dict(match_id=MATCH, scorer="B", assist=None, own_goal=None, minute=4, elapsed_s=230),
        ]), STATS, MATCHES, PLAYERS)
        self.assertNotIn("elapsed_s", rows[0])
        self.assertEqual(rows[1]["elapsed_s"], 230)


if __name__ == "__main__":
    unittest.main()
