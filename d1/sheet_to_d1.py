"""Copy the Google Sheet (and the hand-edited JSON that goes with it) into
the D1 league tables from migrations-league/0001_league_core.sql (the
separate kicks-league database), and read it back.

    python d1/sheet_to_d1.py            # writes d1/out/seed.sql
    python d1/roundtrip_check.py        # proves nothing is lost (see there)

seed.sql is what will later be loaded into the real D1 with
`npx wrangler d1 execute kicks-league --remote --file d1/out/seed.sql`.
It isn't committed: it's rebuilt from the Sheet each time.
"""
from __future__ import annotations

import io
import json
import math
import sqlite3
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "src" / "data"
MIGRATIONS = sorted((ROOT / "migrations-league").glob("*.sql"))  # every league migration, in order
sys.path.insert(0, str(ROOT / "scripts"))
from update_data import SHEET_URLS  # noqa: E402

# Sheet tab -> its columns, in the Sheet's order. read_back() rebuilds the
# tabs with exactly these columns.
TAB_COLUMNS = {
    "matches": ["week", "round", "home_team", "away_team", "home_score", "away_score", "match_id", "league"],
    "player_stats": ["week", "player", "team", "games", "goals", "assists", "own_goals", "league"],
    "players": ["player", "team", "status", "player_id", "primary_position", "secondary_position", "joined_week"],
    "goal_events": ["match_id", "scorer", "assist", "own_goal", "minute"],
    "teams": ["league", "team_id", "team_name", "color"],
}

SCHEDULE_COLUMNS = ["date", "tbd", "type", "league", "week", "title", "title_ko", "time", "time_ko", "location", "note", "note_ko"]


def load_raw_sheets() -> dict[str, pd.DataFrame]:
    """The Sheet tabs exactly as update_data.py reads them, before any
    clean-up (prepare_sheets runs on top of this in both directions)."""
    raw = {name: pd.read_csv(url) for name, url in SHEET_URLS.items()}
    for name, df in raw.items():
        if list(df.columns) != TAB_COLUMNS[name]:
            raise ValueError(f"{name} tab columns changed: {list(df.columns)} (expected {TAB_COLUMNS[name]})")
    return raw


def load_json(name: str):
    return json.loads((DATA / name).read_text(encoding="utf-8"))


def _v(x):
    """A Sheet cell as a SQL value: blank -> None, whole floats -> int."""
    if x is None or (isinstance(x, float) and math.isnan(x)) or x is pd.NA:
        return None
    if isinstance(x, float) and x.is_integer():
        return int(x)
    if hasattr(x, "item"):
        return _v(x.item())
    return x


def build_rows(raw: dict[str, pd.DataFrame]) -> list[tuple[str, dict]]:
    """Every row to insert, in insert order, as (table, {column: value})."""
    rows: list[tuple[str, dict]] = []
    teams_tab = raw["teams"].dropna(how="all")
    players_tab = raw["players"].dropna(how="all")

    # Seasons and leagues, in the order leagues first appear on the teams tab.
    # Leagues already scheduled but without teams yet (e.g. next season's
    # League 1 on schedule.json) come after them.
    scheduled = [e.get("league") for e in load_json("schedule.json") if e.get("league")]
    league_ids = list(dict.fromkeys([*teams_tab["league"], *scheduled]))
    seasons = list(dict.fromkeys(lid.split("-")[0] for lid in league_ids))
    names = {"FA": "Fall", "SP": "Spring", "SU": "Summer"}
    for i, sid in enumerate(seasons):
        rows.append(("seasons", {"season_id": sid, "name": f"{names.get(sid[:2], sid[:2])} 20{sid[2:]}", "sort_order": i}))
    for i, lid in enumerate(league_ids):
        sid, num = lid.split("-")
        rows.append(("leagues", {"league_id": lid, "season_id": sid, "number": int(num.lstrip("L")), "sort_order": i}))

    player_id = dict(zip(players_tab["player"], players_tab["player_id"]))
    for i, r in enumerate(players_tab.itertuples(index=False)):
        rows.append(("players", {
            "player_id": r.player_id, "name": r.player, "status": r.status,
            "primary_position": _v(r.primary_position), "secondary_position": _v(r.secondary_position),
            "joined_week": _v(r.joined_week), "sheet_team": _v(r.team), "sort_order": i,
        }))

    team_info = load_json("team-info.json")
    team_id = {}
    for i, r in enumerate(teams_tab.itertuples(index=False)):
        team_id[(r.league, r.team_name)] = r.team_id
        info = team_info.get(r.league, {}).get(r.team_id, {})
        rows.append(("teams", {
            "league_id": r.league, "team_id": r.team_id, "name": r.team_name, "color": _v(r.color),
            "captain_player_id": player_id[info["captain"]] if info.get("captain") else None,
            "motto": info.get("motto"), "motto_en": info.get("motto_en"),
            "photo": info.get("photo"), "reel": info.get("reel"), "sort_order": i,
        }))

    for i, r in enumerate(raw["matches"].itertuples(index=False)):
        rows.append(("matches", {
            "match_id": r.match_id, "league_id": r.league, "week": _v(r.week), "round": _v(r.round),
            "home_team_id": team_id.get((r.league, r.home_team)) if _v(r.home_team) else None,
            "away_team_id": team_id.get((r.league, r.away_team)) if _v(r.away_team) else None,
            "home_score": _v(r.home_score), "away_score": _v(r.away_score),
            "status": "played" if _v(r.home_score) is not None else "scheduled", "sort_order": i,
        }))
    # Every week already on the Sheet is published: imported as approved.
    for lid, week in dict.fromkeys(zip(raw["matches"]["league"], raw["matches"]["week"])):
        rows.append(("league_weeks", {"league_id": lid, "week": _v(week), "draft_version": 0, "approved_version": 0,
                                      "approved_at": "imported", "approved_by": "sheet"}))

    for i, r in enumerate(raw["player_stats"].itertuples(index=False)):
        key = {"league_id": r.league, "week": _v(r.week), "player_id": player_id[r.player]}
        rows.append(("attendance", {**key, "team_id": team_id[(r.league, r.team)], "games": _v(r.games), "sort_order": i}))
        totals = {"goals": _v(r.goals), "assists": _v(r.assists), "own_goals": _v(r.own_goals)}
        if any(v is not None for v in totals.values()):
            rows.append(("weekly_totals", {**key, **totals}))

    week_team = {(r.league, _v(r.week), r.player): team_id[(r.league, r.team)]
                 for r in raw["player_stats"].itertuples(index=False)}
    match_sides = {r.match_id: (r.league, _v(r.week), team_id.get((r.league, r.home_team)), team_id.get((r.league, r.away_team)))
                   for r in raw["matches"].itertuples(index=False)}
    events = raw["goal_events"]
    for i, r in enumerate(events.itertuples(index=False)):
        if all(_v(x) is None for x in r):
            continue  # blank rows left by the dropdown range
        league, week, home, away = match_sides[r.match_id]
        own = str(_v(r.own_goal) or "").strip().upper() == "Y"
        scorer_team = week_team.get((league, week, r.scorer))
        for_team = (away if scorer_team == home else home) if own else scorer_team
        rows.append(("goal_events", {
            "client_id": f"sheet-{i:04d}", "for_team_id": for_team,
            "match_id": r.match_id, "minute": _v(r.minute), "scorer_player_id": player_id[r.scorer],
            "assist_player_id": player_id[r.assist] if _v(r.assist) else None,
            "own_goal": 1 if str(_v(r.own_goal) or "").strip().upper() == "Y" else 0, "sort_order": i,
        }))

    transfers = load_json("transfers.json")
    i = 0
    for league, moves in transfers.items():
        if league.startswith("_"):
            continue
        for m in moves:
            rows.append(("squad_moves", {"league_id": league, "player_id": player_id[m["player"]], "week": m["week"],
                                         "to_team_id": team_id[(league, m["to"])], "sort_order": i}))
            i += 1

    for i, e in enumerate(load_json("schedule.json")):
        cols = {c: e.get(c) for c in SCHEDULE_COLUMNS}
        cols["league_id"] = cols.pop("league")
        cols["tbd"] = 1 if e.get("tbd") else 0
        extra = {k: v for k, v in e.items() if k not in SCHEDULE_COLUMNS}
        rows.append(("schedule_events", {**cols, "extra_json": json.dumps(extra, ensure_ascii=False) if extra else None, "sort_order": i}))

    for i, a in enumerate(load_json("awards.json")["awards"]):
        rows.append(("awards", {"award_row_id": i + 1, "scope": a["scope"], "award": a["award"], "photo": a.get("photo"), "sort_order": i}))
        for j, w in enumerate(a.get("winners", [])):
            rows.append(("award_winners", {"award_row_id": i + 1, "player_id": player_id[w], "sort_order": j}))
    rows.append(("publish_state", {"id": 1, "published_version": 1}))
    return rows


def load_into(conn: sqlite3.Connection, rows: list[tuple[str, dict]]) -> None:
    conn.execute("PRAGMA foreign_keys = ON")
    for migration in MIGRATIONS:
        conn.executescript(migration.read_text())
    for table, row in rows:
        cols = list(row)
        verb = "INSERT OR REPLACE" if table == "publish_state" else "INSERT"
        conn.execute(f"{verb} INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", [row[c] for c in cols])
    conn.commit()


def _sql_literal(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def seed_sql(rows: list[tuple[str, dict]]) -> str:
    """INSERTs for the real D1 (tables must be empty; run the migration first)."""
    out = ["-- Generated by d1/sheet_to_d1.py from the Google Sheet. Do not edit."]
    for table, row in rows:
        verb = "INSERT OR REPLACE" if table == "publish_state" else "INSERT"
        out.append(f"{verb} INTO {table} ({', '.join(row)}) VALUES ({', '.join(_sql_literal(v) for v in row.values())});")
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------
# Reading back: D1 tables -> the Sheet tabs and JSON files they came from
# ---------------------------------------------------------------------------


def _as_csv_frame(records: list[dict], columns: list[str]) -> pd.DataFrame:
    """Go through CSV text, like the published Sheet does, so pandas infers
    the same types it infers for the real Sheet."""
    buf = io.StringIO()
    pd.DataFrame(records, columns=columns).to_csv(buf, index=False)
    buf.seek(0)
    return pd.read_csv(buf)


def read_back(conn: sqlite3.Connection) -> dict[str, pd.DataFrame]:
    q = lambda sql: [dict(r) for r in conn.execute(sql)]  # noqa: E731
    conn.row_factory = sqlite3.Row
    team_name = {(r["league_id"], r["team_id"]): r["name"] for r in q("SELECT league_id, team_id, name FROM teams")}
    name = {r["player_id"]: r["name"] for r in q("SELECT player_id, name FROM players")}
    i = lambda v: None if v is None else int(v)  # noqa: E731

    sheets = {}
    sheets["teams"] = _as_csv_frame(
        [{"league": r["league_id"], "team_id": r["team_id"], "team_name": r["name"], "color": r["color"]}
         for r in q("SELECT * FROM teams ORDER BY sort_order")], TAB_COLUMNS["teams"])
    sheets["players"] = _as_csv_frame(
        [{"player": r["name"], "team": r["sheet_team"], "status": r["status"], "player_id": r["player_id"],
          "primary_position": r["primary_position"], "secondary_position": r["secondary_position"],
          "joined_week": i(r["joined_week"])} for r in q("SELECT * FROM players ORDER BY sort_order")],
        TAB_COLUMNS["players"])
    sheets["matches"] = _as_csv_frame(
        [{"week": r["week"], "round": r["round"],
          "home_team": team_name.get((r["league_id"], r["home_team_id"])),
          "away_team": team_name.get((r["league_id"], r["away_team_id"])),
          "home_score": i(r["home_score"]), "away_score": i(r["away_score"]),
          "match_id": r["match_id"], "league": r["league_id"]}
         for r in q("SELECT * FROM matches ORDER BY sort_order")], TAB_COLUMNS["matches"])
    sheets["player_stats"] = _as_csv_frame(
        [{"week": r["week"], "player": name[r["player_id"]], "team": team_name[(r["league_id"], r["team_id"])],
          "games": r["games"], "goals": i(r["goals"]), "assists": i(r["assists"]), "own_goals": i(r["own_goals"]),
          "league": r["league_id"]}
         for r in q("""SELECT a.*, t.goals, t.assists, t.own_goals FROM attendance a
                       LEFT JOIN weekly_totals t USING (league_id, week, player_id) ORDER BY a.sort_order""")],
        TAB_COLUMNS["player_stats"])
    sheets["goal_events"] = _as_csv_frame(
        [{"match_id": r["match_id"], "scorer": name[r["scorer_player_id"]],
          "assist": name.get(r["assist_player_id"]), "own_goal": "Y" if r["own_goal"] else None,
          "minute": i(r["minute"])}
         for r in q("SELECT * FROM goal_events WHERE voided_at IS NULL ORDER BY sort_order")],
        TAB_COLUMNS["goal_events"])
    return sheets


SNAPSHOT_SQL = Path(__file__).resolve().parent / "public_snapshot.sql"


def sheets_from_snapshot(snapshot: dict) -> dict[str, pd.DataFrame]:
    """The Sheet tabs rebuilt from the one-statement public snapshot
    (d1/public_snapshot.sql) - what the data workflow will read from D1."""
    team_name = {(t["league_id"], t["team_id"]): t["name"] for t in snapshot["teams"]}
    name = {p["player_id"]: p["name"] for p in snapshot["players"]}
    return {
        "teams": _as_csv_frame([{"league": t["league_id"], "team_id": t["team_id"], "team_name": t["name"],
                                 "color": t["color"]} for t in snapshot["teams"]], TAB_COLUMNS["teams"]),
        "players": _as_csv_frame([{"player": p["name"], "team": p["sheet_team"], "status": p["status"],
                                   "player_id": p["player_id"], "primary_position": p["primary_position"],
                                   "secondary_position": p["secondary_position"], "joined_week": p["joined_week"]}
                                  for p in snapshot["players"]], TAB_COLUMNS["players"]),
        "matches": _as_csv_frame([{"week": m["week"], "round": m["round"],
                                   "home_team": team_name.get((m["league_id"], m["home_team_id"])),
                                   "away_team": team_name.get((m["league_id"], m["away_team_id"])),
                                   "home_score": m["home_score"], "away_score": m["away_score"],
                                   "match_id": m["match_id"], "league": m["league_id"],
                                   "cancelled": m.get("cancelled") or None,
                                   "provisional": m.get("provisional") or None}
                                  for m in snapshot["matches"]],
                                 # Like elapsed_s below: each column is there only once some match has it
                                 # (cancelled; provisional = an open week's ended match, publishOpen).
                                 TAB_COLUMNS["matches"] + [c for c in ("cancelled", "provisional") if any(
                                     m.get(c) for m in snapshot["matches"])]),
        "player_stats": _as_csv_frame([{"week": a["week"], "player": name[a["player_id"]],
                                        "team": team_name[(a["league_id"], a["team_id"])], "games": a["games"],
                                        "goals": a["goals"], "assists": a["assists"], "own_goals": a["own_goals"],
                                        "league": a["league_id"]} for a in snapshot["attendance"]],
                                      TAB_COLUMNS["player_stats"]),
        "goal_events": _as_csv_frame([{"match_id": g["match_id"], "scorer": name.get(g["scorer_player_id"]),
                                       "assist": name.get(g["assist_player_id"]),
                                       "own_goal": "Y" if g["own_goal"] else None, "minute": g["minute"],
                                       "elapsed_s": g.get("elapsed_s")}
                                      for g in snapshot["goal_events"]],
                                     # Seconds only once some goal has them (the admin page's clock), so a
                                     # snapshot of the Sheet era reads back exactly like the Sheet tab.
                                     TAB_COLUMNS["goal_events"] + (["elapsed_s"] if any(
                                         g.get("elapsed_s") is not None for g in snapshot["goal_events"]) else [])),
    }


def read_snapshot(conn: sqlite3.Connection) -> dict:
    return json.loads(conn.execute(SNAPSHOT_SQL.read_text()).fetchone()[0])


def read_back_json(conn: sqlite3.Connection) -> dict[str, object]:
    conn.row_factory = sqlite3.Row
    q = lambda sql: [dict(r) for r in conn.execute(sql)]  # noqa: E731
    name = {r["player_id"]: r["name"] for r in q("SELECT player_id, name FROM players")}
    team_name = {(r["league_id"], r["team_id"]): r["name"] for r in q("SELECT league_id, team_id, name FROM teams")}

    schedule = []
    for r in q("SELECT * FROM schedule_events ORDER BY sort_order"):
        e = {c: r[c] for c in SCHEDULE_COLUMNS if c not in ("league", "tbd")}
        e["league"] = r["league_id"]
        if r["tbd"]:
            e["tbd"] = True
        e.update(json.loads(r["extra_json"] or "{}"))
        schedule.append({k: v for k, v in e.items() if v is not None})

    team_info: dict = {}
    for r in q("SELECT * FROM teams ORDER BY sort_order"):
        info = {"captain": name.get(r["captain_player_id"]), "motto": r["motto"], "motto_en": r["motto_en"],
                "photo": r["photo"], "reel": r["reel"]}
        info = {k: v for k, v in info.items() if v is not None}
        if info:
            team_info.setdefault(r["league_id"], {})[r["team_id"]] = info

    transfers: dict = {r["league_id"]: [] for r in q("SELECT league_id FROM teams GROUP BY league_id ORDER BY MIN(sort_order)")}
    for r in q("SELECT * FROM squad_moves ORDER BY sort_order"):
        transfers[r["league_id"]].append({"player": name[r["player_id"]], "week": r["week"],
                                          "to": team_name[(r["league_id"], r["to_team_id"])]})

    awards = []
    for a in q("SELECT * FROM awards ORDER BY sort_order"):
        winners = [name[w["player_id"]] for w in q(
            f"SELECT player_id FROM award_winners WHERE award_row_id = {a['award_row_id']} ORDER BY sort_order")]
        entry = {"scope": a["scope"], "award": a["award"], "winners": winners}
        if a["photo"]:
            entry["photo"] = a["photo"]
        awards.append(entry)
    return {"schedule.json": schedule, "team-info.json": team_info, "transfers.json": transfers, "awards": awards}


def main() -> None:
    rows = build_rows(load_raw_sheets())
    out = Path(__file__).resolve().parent / "out"
    out.mkdir(exist_ok=True)
    (out / "seed.sql").write_text(seed_sql(rows), encoding="utf-8")
    counts: dict[str, int] = {}
    for table, _ in rows:
        counts[table] = counts.get(table, 0) + 1
    print("Wrote d1/out/seed.sql:", ", ".join(f"{t} {n}" for t, n in counts.items()))


if __name__ == "__main__":
    main()
