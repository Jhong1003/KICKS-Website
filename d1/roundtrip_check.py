"""Step 2 check of the D1 move: nothing is lost on the way into D1.

1. Copies the Sheet (and schedule / team-info / transfers / awards JSON) into
   a throwaway SQLite database built from migrations/0007_league_core.sql,
   with every constraint and foreign key on.
2. Reads the tables back into Sheet tabs and JSON, and checks they're
   identical to what went in (cell for cell, same types).
   Does the same through d1/public_snapshot.sql, the single statement the
   data workflow will read the site's data with.
3. Runs the site's whole pipeline (update_data.py) on the Sheet, on the
   read-back tables and on the public snapshot, and checks every generated file is
   byte-for-byte the same: standings, results, player stats, profiles,
   badges, goal events.
4. Says whether the committed src/data matches the Sheet right now (if not,
   the Sheet has changes the site hasn't picked up yet - not a D1 problem).

    python d1/roundtrip_check.py      # exit code 1 if anything differs
"""
from __future__ import annotations

import copy
import filecmp
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sheet_to_d1 as s2d  # noqa: E402
import update_data as ud  # noqa: E402  (sheet_to_d1 put scripts/ on the path)

OUTPUTS = ["leagues.json", "league_table.json", "standings_history.json", "matches.json",
           "week_summaries.json", "goal_events.json", "player_leaderboard.json", "player_profiles.json",
           "data-updates.json"]


def run_pipeline(raw: dict[str, pd.DataFrame], out_dir: Path) -> None:
    """update_data.main(), on the given tabs, writing into out_dir."""
    shutil.copytree(s2d.DATA, out_dir, dirs_exist_ok=True)
    ud.DATA_DIR = out_dir
    sheets = ud.prepare_sheets({k: v.copy() for k, v in raw.items()})
    ud._check_leagues(sheets["teams"], sheets["matches"], sheets["player_stats"])
    sheets = ud.resolve_ids(sheets)
    matches, player_stats, players, teams = (sheets[k] for k in ("matches", "player_stats", "players", "teams"))
    leagues = ud.build_leagues(teams, matches)
    rosters = ud.build_rosters(player_stats, players)
    league_table = ud.build_league_table(matches, player_stats, rosters)
    history = ud.build_standings_history(matches, player_stats, players)
    ud._check_history(history, league_table)
    ud.write_json("leagues.json", leagues)
    ud.write_json("league_table.json", league_table)
    ud.write_json("standings_history.json", history)
    ud.write_json("matches.json", ud.build_matches(matches))
    ud.write_json("week_summaries.json", ud.build_week_summaries(matches))
    goal_rows = ud.build_goal_events(sheets["goal_events"], player_stats, matches, players)
    ud.write_json("goal_events.json", goal_rows)
    ud.write_json("player_leaderboard.json", ud.build_leaderboard(player_stats, players))
    ud.write_json("player_profiles.json", ud.build_player_profiles(
        player_stats, players, [x["id"] for x in leagues], matches, league_table, sheets["goal_events"], goal_rows))
    ud.update_metadata(out_dir, now="1970-01-01T00:00:00+00:00")


def main() -> int:
    problems: list[str] = []
    raw = s2d.load_raw_sheets()
    rows = s2d.build_rows(copy.deepcopy(raw))
    conn = sqlite3.connect(":memory:")
    s2d.load_into(conn, rows)
    print("Loaded into SQLite:", ", ".join(
        f"{t} {conn.execute(f'SELECT COUNT(*) FROM {t}').fetchone()[0]}"
        for t in dict.fromkeys(t for t, _ in rows)))
    fk = conn.execute("PRAGMA foreign_key_check").fetchall()
    if fk:
        problems.append(f"foreign key problems: {fk[:5]}")

    back = s2d.read_back(conn)
    snap = s2d.sheets_from_snapshot(s2d.read_snapshot(conn))
    for label, frames in (("tables", back), ("public snapshot", snap)):
        for tab in s2d.TAB_COLUMNS:
            want = raw[tab].dropna(how="all").reset_index(drop=True)
            try:
                pd.testing.assert_frame_equal(frames[tab], want, check_dtype=True)
                print(f"  {label:15} tab {tab:13} same ({len(want)} rows)")
            except AssertionError as e:
                problems.append(f"{label}: tab {tab} differs after the round trip:\n{e}")

    json_back = s2d.read_back_json(conn)
    originals = {
        "schedule.json": s2d.load_json("schedule.json"),
        "team-info.json": s2d.load_json("team-info.json"),
        "transfers.json": {k: v for k, v in s2d.load_json("transfers.json").items() if not k.startswith("_")},
        "awards": s2d.load_json("awards.json")["awards"],
    }
    for key, want in originals.items():
        if json_back[key] == want:
            print(f"  {key:15} same")
        else:
            problems.append(f"{key} differs after the round trip")

    with tempfile.TemporaryDirectory() as tmp:
        from_sheet, from_d1 = Path(tmp) / "sheet", Path(tmp) / "d1"
        from_snap = Path(tmp) / "snapshot"
        run_pipeline(raw, from_sheet)
        run_pipeline(back, from_d1)
        run_pipeline(snap, from_snap)
        for name in OUTPUTS:
            same = [filecmp.cmp(from_sheet / name, d / name, shallow=False) for d in (from_d1, from_snap)]
            if all(same):
                print(f"  site file {name:24} same (tables and public snapshot)")
            else:
                problems.append(f"site file {name} differs between the Sheet and D1 (tables, snapshot: {same})")
        stale = [n for n in OUTPUTS[:-1] if not filecmp.cmp(from_sheet / n, s2d.DATA / n, shallow=False)]
        print("Committed src/data vs the Sheet now:",
              "up to date" if not stale else f"Sheet has changes not on the site yet ({', '.join(stale)})")

    if problems:
        print("\nFAILED:\n" + "\n".join(problems))
        return 1
    print("\nOK: the Sheet goes into D1 and comes back out with nothing lost or changed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
