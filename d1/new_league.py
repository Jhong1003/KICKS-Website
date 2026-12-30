"""Set up a new league in kicks-league from one small JSON file (SP27 on).

The file says what the board decided; nothing is guessed. Example
(d1/leagues/example.json):

    {
      "league": "SP27-L1", "season": "SP27", "season_name": "Spring 2027", "number": 1,
      "weeks": 5, "rounds_per_week": 3,
      "teams": [
        {"id": "T1", "name": "...", "color": "#d64545", "players": ["홍지환", "..."]},
        {"id": "T2", "name": "...", "color": "#2f6fd6", "players": ["..."]},
        {"id": "T3", "name": "...", "color": "#c99a00", "players": ["..."]}
      ],
      "new_players": ["(names not on the players list yet)"]
    }

- Players are matched by their exact name on the players list. A name that
  isn't there must be listed in `new_players` too, or nothing is written.
  New players get the next P ids, status `new` (as on the Sheet).
- Fixtures: three teams, every pair once per round, `rounds_per_week`
  rounds a week; the order turns each week and home/away swaps every other
  week. To use a different plan, give `"fixtures": {"1": [["T1","T2"], ...], ...}`
  (per week, in order; rounds are filled three matches at a time).
- Writes d1/out/new_league_<league>.sql and checks it first on a throwaway
  copy of the live league records (read from /api/league/public) with every
  constraint on. The teams show on the site from the next data update after the
  SQL is loaded, so load it only when they may be seen.

    python3 d1/new_league.py d1/leagues/SP27-L1.json
    npx wrangler d1 execute kicks-league --remote --file d1/out/new_league_SP27-L1.sql

The league's dates stay in src/data/schedule.json and its rules in
src/data/league-config.json, as before; this warns when they don't match.
"""
from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sheet_to_d1 as s2d  # noqa: E402
import league_source  # noqa: E402  (sheet_to_d1 put scripts/ on the path)


def fail(message: str) -> None:
    sys.exit(f"Not written: {message}")


def fixtures_for(spec: dict) -> dict[int, list[tuple[str, str]]]:
    teams = [t["id"] for t in spec["teams"]]
    if "fixtures" in spec:
        return {int(week): [tuple(pair) for pair in pairs] for week, pairs in spec["fixtures"].items()}
    if len(teams) != 3:
        fail("the default fixture plan is for three teams; give \"fixtures\" for any other number")
    a, b, c = teams
    cycle = [(a, b), (b, c), (c, a)]
    plan = {}
    for week in range(1, spec["weeks"] + 1):
        turned = cycle[(week - 1) % 3:] + cycle[:(week - 1) % 3]
        if week % 2 == 0:
            turned = [(away, home) for home, away in turned]
        plan[week] = turned * spec["rounds_per_week"]
    return plan


def build_sql(spec: dict, players: list[dict]) -> tuple[str, dict]:
    for key in ("league", "season", "number", "weeks", "rounds_per_week", "teams"):
        if key not in spec:
            fail(f"\"{key}\" is missing from the file")
    league = spec["league"]
    by_name = {p["name"]: p["player_id"] for p in players}
    new_names = [n for n in spec.get("new_players", []) if n not in by_name]
    rostered = [name for t in spec["teams"] for name in t["players"]]
    dupes = sorted({n for n in rostered if rostered.count(n) > 1})
    if dupes:
        fail(f"on two teams (or twice on one): {', '.join(dupes)}")
    unknown = [n for n in rostered if n not in by_name and n not in new_names]
    if unknown:
        fail(f"not on the players list and not in new_players: {', '.join(unknown)}")

    next_id = max((int(p["player_id"][1:]) for p in players), default=0) + 1
    new_ids = {}
    for name in new_names:
        new_ids[name] = f"P{next_id:03d}"
        next_id += 1
    ids = {**by_name, **new_ids}

    q = lambda v: s2d._sql_literal(v)  # noqa: E731
    lines = [f"-- New league {league}, written by d1/new_league.py. Run once.",
             f"INSERT OR IGNORE INTO seasons (season_id, name, sort_order) VALUES ({q(spec['season'])}, "
             f"{q(spec.get('season_name'))}, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM seasons));",
             f"INSERT OR IGNORE INTO leagues (league_id, season_id, number, sort_order) VALUES ({q(league)}, {q(spec['season'])}, "
             f"{int(spec['number'])}, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM leagues));"]
    for name in new_names:
        lines.append(f"INSERT INTO players (player_id, name, status, sort_order) VALUES ({q(new_ids[name])}, {q(name)}, 'new', (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM players));")
    for i, team in enumerate(spec["teams"]):
        lines.append(f"INSERT INTO teams (league_id, team_id, name, color, sort_order) VALUES ({q(league)}, {q(team['id'])}, "
                     f"{q(team['name'])}, {q(team.get('color'))}, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM teams));")
    order = 0
    for team in spec["teams"]:
        for name in team["players"]:
            lines.append(f"INSERT INTO league_rosters (league_id, player_id, team_id, sort_order) VALUES "
                         f"({q(league)}, {q(ids[name])}, {q(team['id'])}, {order});")
            order += 1
    plan = fixtures_for(spec)
    empty = [w for w in range(1, spec["weeks"] + 1) if not plan.get(w)]
    if empty or any(w not in range(1, spec["weeks"] + 1) for w in plan):
        fail(f"the fixtures must cover weeks 1 to {spec['weeks']} exactly (no matches in week {empty or 'outside them'})")
    team_ids = {t["id"] for t in spec["teams"]}
    for week in range(1, spec["weeks"] + 1):
        lines.append(f"INSERT INTO league_weeks (league_id, week) VALUES ({q(league)}, {week});")
        for n, (home, away) in enumerate(plan.get(week, []), start=1):
            if home not in team_ids or away not in team_ids or home == away:
                fail(f"week {week} match {n}: {home} vs {away} isn't two of this league's teams")
            round_no = (n - 1) // 3 + 1
            lines.append(f"INSERT INTO matches (match_id, league_id, week, round, home_team_id, away_team_id, status, sort_order) VALUES "
                         f"({q(f'{league}-W{week:02d}-M{n:02d}')}, {q(league)}, {week}, {round_no}, {q(home)}, {q(away)}, 'scheduled', "
                         f"(SELECT COALESCE(MAX(sort_order), -1) + 1 FROM matches));")
    summary = {"teams": len(spec["teams"]), "players": len(rostered), "new_players": new_names,
               "weeks": spec["weeks"], "matches": sum(len(v) for v in plan.values())}
    return "\n".join(lines) + "\n", summary


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 1
    spec = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))

    # A throwaway copy of the league records as they are now, all migrations, every constraint on.
    raw = s2d.sheets_from_snapshot(league_source.load_snapshot())
    conn = sqlite3.connect(":memory:")
    s2d.load_into(conn, s2d.build_rows(raw))
    conn.row_factory = sqlite3.Row
    players = [dict(r) for r in conn.execute("SELECT player_id, name FROM players")]
    # schedule.json alone already makes a `leagues` row; teams mean it has been set up.
    if conn.execute("SELECT 1 FROM teams WHERE league_id = ?", (spec.get("league"),)).fetchone():
        fail(f"{spec['league']} already has its teams")

    sql, summary = build_sql(spec, players)
    try:
        conn.executescript(sql)
    except sqlite3.Error as e:
        fail(f"the SQL doesn't fit the database: {e}")
    if conn.execute("PRAGMA foreign_key_check").fetchall():
        fail("foreign key problems")

    out = s2d.ROOT / "d1" / "out" / f"new_league_{spec['league']}.sql"
    out.parent.mkdir(exist_ok=True)
    out.write_text(sql, encoding="utf-8")
    print(f"OK: {spec['league']}: {summary['teams']} teams, {summary['players']} players"
          f"{' (new: ' + ', '.join(summary['new_players']) + ')' if summary['new_players'] else ''}, "
          f"{summary['weeks']} weeks, {summary['matches']} matches. Checked on a copy; written to {out.relative_to(s2d.ROOT)}")

    schedule = json.loads((s2d.DATA / "schedule.json").read_text(encoding="utf-8"))
    dated = {e["week"] for e in schedule if e.get("type") == "league" and e.get("league") == spec["league"]}
    missing = [w for w in range(1, spec["weeks"] + 1) if w not in dated]
    if missing:
        print(f"Note: schedule.json has no date for week(s) {missing} of {spec['league']}.")
    extra = sorted(w for w in dated if w > spec["weeks"])
    if extra:
        print(f"Note: schedule.json also has week(s) {extra} of {spec['league']}, which this file leaves out: "
              "the data update refuses the records until they match.")
    config = json.loads((s2d.DATA / "league-config.json").read_text(encoding="utf-8"))
    rules = {**config["_default"], **config.get(spec["league"], {})}
    if rules["weeks"] != spec["weeks"]:
        print(f"Note: league-config.json says {rules['weeks']} weeks for {spec['league']}, this file says {spec['weeks']}.")
    if rules["matches_per_week"] != len(fixtures_for(spec).get(1, [])):
        print(f"Note: league-config.json expects {rules['matches_per_week']} matches a week, week 1 here has "
              f"{len(fixtures_for(spec).get(1, []))}.")
    kits = json.loads((s2d.DATA / "team-kits.json").read_text(encoding="utf-8"))["kits"].get(spec["league"], {})
    bare = [t["id"] for t in spec["teams"] if t["id"] not in kits]
    if bare:
        print(f"Note: team-kits.json has no uniform for {', '.join(bare)} of {spec['league']}: their players' characters wear white until it does.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
