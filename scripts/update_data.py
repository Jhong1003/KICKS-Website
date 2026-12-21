"""Pull KICKS league data from Google Sheets and build the site's JSON data.

Reads the published-to-web CSV tabs (matches, player_stats, players,
goal_events, teams), computes the league table, player leaderboard and
player profiles with pandas, and writes the results to src/data/ for the
Astro site to read directly.

Names only exist at the edges: people type player and team *names* into the
sheet, resolve_ids() swaps them for ids (players tab player_id, teams tab
team_id) right after loading, and everything after that - and every
generated JSON file - works on ids. The site joins names back in only when
rendering.

Everything is computed per league (e.g. FA26-L1, FA26-L2): each league has
its own teams and restarts at week 1, and nothing is summed across leagues.
Per-league rules (points, finals week, ...) live in src/data/league-config.json.

Run manually after the Google Sheet is updated each week:

    python scripts/update_data.py
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

from data_updates import update_metadata

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

# Published-to-web CSV export links (Google Sheets > File > Share > Publish
# to web), one per tab. `gid` selects the tab.
_SHEET_BASE = (
    "https://docs.google.com/spreadsheets/d/e/"
    "2PACX-1vTXDgJDnllBZEDUnUNNM70nv8ywcjluVXjMGtu08nnUBG7nAFnrcKwqPGnSLj0rEoxc2pn5ESHXQVSa/pub"
)
SHEET_URLS = {
    "matches": f"{_SHEET_BASE}?gid=1550061733&single=true&output=csv",
    "player_stats": f"{_SHEET_BASE}?gid=1936064582&single=true&output=csv",
    "players": f"{_SHEET_BASE}?gid=1375969708&single=true&output=csv",
    "goal_events": f"{_SHEET_BASE}?gid=271544291&single=true&output=csv",
    "teams": f"{_SHEET_BASE}?gid=561676455&single=true&output=csv",
}

DATA_DIR = Path(__file__).resolve().parent.parent / "src" / "data"
SCHEDULE_PATH = DATA_DIR / "schedule.json"

LEAGUE_CONFIG_PATH = DATA_DIR / "league-config.json"

LOSS_POINTS = 0


def _load_league_config() -> dict:
    return json.loads(LEAGUE_CONFIG_PATH.read_text(encoding="utf-8"))


LEAGUE_CONFIG = _load_league_config()


def league_rules(league: str) -> dict:
    """Rules for one league: league-config.json's "_default" overlaid with
    whatever that league lists for itself (a league not listed at all just
    gets the defaults)."""
    return {**LEAGUE_CONFIG["_default"], **LEAGUE_CONFIG.get(league, {})}


def _load_league_week_dates() -> dict[tuple[str, int], str]:
    """Map (league, league week number) -> ISO date, read from schedule.json.

    schedule.json is the season's single source of truth for dates, since
    non-league events (friendlies, sports day, etc.) interrupt what would
    otherwise be an every-7-days cadence — a fixed weeks-since-start formula
    can't account for those gaps. Update schedule.json, not this function,
    at the start of a new league or whenever the calendar changes.
    """
    schedule = json.loads(SCHEDULE_PATH.read_text(encoding="utf-8"))
    return {
        (entry["league"], entry["week"]): entry["date"]
        for entry in schedule
        if entry.get("type") == "league" and entry.get("date")
    }


LEAGUE_WEEK_DATES = _load_league_week_dates()


def _week_date(league: str, week: int) -> str:
    """ISO date (YYYY-MM-DD) a given league week falls on, per schedule.json."""
    try:
        return LEAGUE_WEEK_DATES[(league, week)]
    except KeyError:
        raise ValueError(
            f"No date for {league} week {week} in schedule.json — add a "
            f'{{"type": "league", "league": "{league}", "week": {week}, ...}} entry there.'
        ) from None


# ---------------------------------------------------------------------------
# Load
# ---------------------------------------------------------------------------


def _event_key(match_id: str) -> tuple[str, int] | None:
    """Pull (league, league week) out of a match_id like "FA26-L1-W03-M07"."""
    if not isinstance(match_id, str):
        return None
    parts = match_id.split("-")
    for index, part in enumerate(parts):
        if part.startswith("W") and part[1:].isdigit() and index > 0:
            return "-".join(parts[:index]), int(part[1:])
    return None


def _merge_goal_events(player_stats: pd.DataFrame, goal_events: pd.DataFrame) -> pd.DataFrame:
    """Recompute goals/assists/own_goals from goal_events, week by week.

    From the week goal_events starts being used, that tab is the source of
    truth: staff enter one row per goal and leave player_stats' goals,
    assists and own_goals blank. Earlier weeks were only ever recorded as
    weekly totals typed straight into player_stats, so they're left
    untouched — a (league, week) is rewritten only if it has at least one
    event.

    Every player row in a rewritten week is reset to 0 first, so a player
    who didn't score reads as an observed 0 rather than a blank.
    """
    events = goal_events.dropna(subset=["match_id", "scorer"]).copy()
    if events.empty:
        return player_stats

    keys = events["match_id"].apply(_event_key)
    events = events[keys.notna()].copy()
    if events.empty:
        return player_stats

    keys = keys[keys.notna()]
    events["league"] = keys.apply(lambda key: key[0])
    events["week"] = keys.apply(lambda key: key[1])
    events["is_own_goal"] = events["own_goal"].astype(str).str.strip().str.upper() == "Y"

    goals = events[~events["is_own_goal"]].groupby(["league", "week", "scorer"]).size()
    own_goals = events[events["is_own_goal"]].groupby(["league", "week", "scorer"]).size()
    assisted = events.dropna(subset=["assist"])
    assists = assisted.groupby(["league", "week", "assist"]).size()

    event_weeks = set(zip(events["league"], events["week"]))
    stats = player_stats.copy()
    rewrite = pd.MultiIndex.from_frame(stats[["league", "week"]]).isin(list(event_weeks))
    stats.loc[rewrite, ["goals", "assists", "own_goals"]] = 0

    for idx in stats.index[rewrite]:
        key = (stats.at[idx, "league"], stats.at[idx, "week"], stats.at[idx, "player"])
        stats.at[idx, "goals"] = int(goals.get(key, 0))
        stats.at[idx, "assists"] = int(assists.get(key, 0))
        stats.at[idx, "own_goals"] = int(own_goals.get(key, 0))

    return stats


def load_sheets() -> dict[str, pd.DataFrame]:
    """The league records as DataFrames, one per tab, from D1 or the Sheet (league_source.py)."""
    import league_source

    if league_source.source() == "d1":
        return prepare_sheets(league_source.load_d1_sheets())
    return prepare_sheets({name: pd.read_csv(url) for name, url in SHEET_URLS.items()})


def prepare_sheets(sheets: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame]:
    """The clean-up every loaded copy of the sheet gets, wherever it came
    from (the published CSVs above, or an .xlsx export in qa/)."""
    # Drop the all-blank rows a wide dropdown range leaves in the CSV export.
    sheets["goal_events"] = sheets["goal_events"].dropna(how="all")

    # `minute` is a newer goal_events column (FA26-L2 onward). Default it in
    # here so a sheet exported before it existed still loads; a blank minute
    # on a week that has them is caught by validate_data.py, not silently kept.
    if "minute" not in sheets["goal_events"].columns:
        sheets["goal_events"]["minute"] = pd.NA

    # A cancelled match counts as never planned (the club's rule, 2026-12-19): no result, and a
    # week or league is finished without it. Only D1 records it; on the Sheet none is.
    matches = sheets["matches"]
    matches["cancelled"] = matches["cancelled"].eq(1) if "cancelled" in matches.columns else False
    # An ended match of a week not confirmed (확정) yet (club rule, 2026-12-20; publishOpen in
    # functions/api/league.js): shown like any other, but it may still change or go.
    matches["provisional"] = matches["provisional"].eq(1) if "provisional" in matches.columns else False

    # own_goals is a newer player_stats column (blank/absent means 0) -
    # default it in here, once, so every caller (this script and
    # validate_data.py) can just assume the column exists.
    player_stats = sheets["player_stats"]
    if "own_goals" not in player_stats.columns:
        player_stats["own_goals"] = 0
    else:
        player_stats["own_goals"] = player_stats["own_goals"].fillna(0)

    sheets["player_stats"] = _merge_goal_events(player_stats, sheets["goal_events"])

    return sheets


# ---------------------------------------------------------------------------
# Names -> ids
# ---------------------------------------------------------------------------


def build_id_maps(players: pd.DataFrame, teams: pd.DataFrame) -> tuple[dict[str, str], dict[tuple[str, str], str]]:
    """The only place a typed name is turned into an id.

    - player name -> player_id (players tab). Names are assumed unique for
      now; a duplicate is an error rather than a silent guess. If two
      members ever share a name, this is the function to change (e.g. have
      staff type a disambiguated name, or the player_id itself, in the
      other tabs) - nothing downstream looks at names.
    - (league, team_name) -> team_id (teams tab). Team names and ids are
      only unique within a league (every league has its own T1, T2, ...).
    """
    problems = []
    names = players["player"]
    ids = players["player_id"]
    for label, column in (("player", names), ("player_id", ids)):
        if column.isna().any():
            problems.append(f"players tab has rows with a blank `{label}`")
        duplicated = sorted(set(column[column.duplicated() & column.notna()]))
        if duplicated:
            problems.append(f"players tab has duplicate {label}(s): {duplicated}")
    if problems:
        raise ValueError("; ".join(problems))

    player_ids = dict(zip(names, ids))
    team_ids = {
        (league, name): team_id
        for league, name, team_id in zip(teams["league"], teams["team_name"], teams["team_id"])
    }
    return player_ids, team_ids


def resolve_ids(sheets: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame]:
    """Swap every player/team name in matches and player_stats for its id.

    matches: home_team/away_team -> home_team_id/away_team_id.
    player_stats: player/team -> player_id/team_id.
    players keeps both `player` (the display name) and `player_id` - it's
    the table names are joined back from. goal_events has already been
    folded into player_stats by load_sheets(); after that it's only read
    for per-match badges (_max_match_goals), which maps its scorer names
    to ids itself.

    A name that doesn't resolve fails the whole run, listing every one at
    once. validate_data.py (check_team_names / check_player_names_known /
    check_player_ids) reports the same problems first, with sheet row
    numbers - this is the backstop for running update_data.py on its own.
    """
    players, teams = sheets["players"].copy(), sheets["teams"].copy()
    # A stray space around an id would otherwise split one player/team in two.
    players["player_id"] = players["player_id"].str.strip()
    teams["team_id"] = teams["team_id"].str.strip()
    player_ids, team_ids = build_id_maps(players, teams)
    unknown: set[str] = set()

    def team_id(league: str, name: str) -> str | None:
        if pd.isna(name):
            return None
        if (league, name) not in team_ids:
            unknown.add(f"team '{name}' ({league})")
        return team_ids.get((league, name))

    def player_id(name: str) -> str | None:
        if name not in player_ids:
            unknown.add(f"player '{name}'")
        return player_ids.get(name)

    matches = sheets["matches"].copy()
    for side in ("home", "away"):
        matches[f"{side}_team"] = [team_id(l, n) for l, n in zip(matches["league"], matches[f"{side}_team"])]
    matches = matches.rename(columns={"home_team": "home_team_id", "away_team": "away_team_id"})

    stats = sheets["player_stats"].copy()
    stats["player"] = stats["player"].map(player_id)
    stats["team"] = [team_id(l, n) for l, n in zip(stats["league"], stats["team"])]
    stats = stats.rename(columns={"player": "player_id", "team": "team_id"})

    if unknown:
        raise ValueError(
            "Names not found on the players/teams tabs (run validate_data.py for row numbers): "
            + ", ".join(sorted(unknown))
        )
    stats = with_full_games(stats, matches)
    return {**sheets, "matches": matches, "player_stats": stats, "players": players, "teams": teams}


# ---------------------------------------------------------------------------
# League table
# ---------------------------------------------------------------------------


def _match_points(goals_for: float, goals_against: float, league: str, week: int) -> int:
    """Points a team earns for one match, given that league's scoring rule."""
    rules = league_rules(league)
    if goals_for > goals_against:
        return rules["final_win_points"] if week >= rules["final_week"] else rules["win_points"]
    if goals_for == goals_against:
        return rules["draw_points"]
    return LOSS_POINTS


def is_settled(matches: pd.DataFrame) -> bool:
    """Nothing left to play: every match has a score or was cancelled."""
    return bool((matches[["home_score", "away_score"]].notna().all(axis=1) | matches["cancelled"]).all())


def with_full_games(player_stats: pd.DataFrame, matches: pd.DataFrame) -> pd.DataFrame:
    """Add `full_games`: how many games that player's team had that week, GAMES_PER_WEEK less
    its cancelled ones. Playing them all is a full week attended, and a week with none left
    (0) isn't a week anyone missed. `games` is cut down to it: the admin page records someone
    present with all of the week's matches, whatever is cancelled before or after."""
    off = matches[matches["cancelled"]]
    sides = pd.concat([off[["league", "week", side]].rename(columns={side: "team_id"}) for side in ("home_team_id", "away_team_id")])
    cancelled = sides.groupby(["league", "week", "team_id"]).size().to_dict()
    player_stats = player_stats.copy()
    player_stats["full_games"] = [
        max(0, GAMES_PER_WEEK - cancelled.get(key, 0))
        for key in zip(player_stats["league"], player_stats["week"], player_stats["team_id"])
    ]
    if cancelled:
        over = player_stats["games"] > player_stats["full_games"]
        player_stats.loc[over, "games"] = player_stats.loc[over, "full_games"]
    return player_stats


def _weeks_attended(rows: pd.DataFrame) -> int:
    """Full weeks attended, from games: GAMES_PER_WEEK games, or all of a week cut short."""
    rows = rows[rows["full_games"] > 0]
    return int((rows["games"] * GAMES_PER_WEEK / rows["full_games"]).sum() / GAMES_PER_WEEK)


def _weeks_played(league_stats: pd.DataFrame, rows: pd.DataFrame) -> int:
    """Weeks the league has played, less the ones this player's team had every match cancelled."""
    played = set(league_stats.loc[league_stats["full_games"] > 0, "week"])
    return len(played - set(rows.loc[rows["full_games"] == 0, "week"]))


def _team_match_rows(matches: pd.DataFrame) -> pd.DataFrame:
    """Expand each match into one row per team (home + away perspective).

    This "long" shape makes it a single groupby to tally wins/draws/losses
    and goals for/against per team, instead of tracking home and away stats
    separately and merging them back together.
    """
    played = matches.dropna(subset=["home_score", "away_score"]).copy()

    home_rows = played.rename(columns={"home_team_id": "team_id", "away_team_id": "opponent_id"})
    home_rows["goals_for"] = played["home_score"]
    home_rows["goals_against"] = played["away_score"]

    away_rows = played.rename(columns={"away_team_id": "team_id", "home_team_id": "opponent_id"})
    away_rows["goals_for"] = played["away_score"]
    away_rows["goals_against"] = played["home_score"]

    columns = ["league", "week", "team_id", "opponent_id", "goals_for", "goals_against"]
    team_rows = pd.concat([home_rows[columns], away_rows[columns]], ignore_index=True)

    team_rows["points"] = team_rows.apply(
        lambda row: _match_points(row["goals_for"], row["goals_against"], row["league"], row["week"]), axis=1
    )
    team_rows["result"] = np.select(
        [team_rows["goals_for"] > team_rows["goals_against"], team_rows["goals_for"] == team_rows["goals_against"]],
        ["win", "draw"],
        default="loss",
    )
    return team_rows


def _participation_rates(team_rows: pd.DataFrame, player_stats: pd.DataFrame, roster: pd.DataFrame) -> pd.Series:
    """Tiebreaker: how much of each team's active roster actually shows up.

    rate = (total games played by the team's active roster)
           / (active roster size x games the team played)

    "Games the team played" is read week by week: whichever player(s)
    attended every session that week share the same `games` value, so the
    week's max is that team's session size. Those weekly session sizes are
    summed across every week the team has games on record.

    Deliberately computed from *every* recorded player_stats row, not just
    the active roster: it's meant to be an objective fact ("how many
    sessions did this team hold"), independent of anyone's current roster
    status. If it were computed from the roster-filtered rows instead, a
    player leaving mid-season (see AGENTS.md's "Player status" section)
    would retroactively shrink *past* weeks' session size too whenever
    they happened to be the one who set that week's max — silently
    understating how much everyone still on the roster actually showed
    up for. "Games played by the roster" (the numerator, just below) is
    the one figure that's intentionally scoped to today's active roster.
    """
    roster_size = roster.groupby("team_id")["player_id"].nunique()

    team_games_per_week = player_stats.groupby(["team_id", "week"])["games"].max()
    team_total_games = team_games_per_week.groupby("team_id").sum()

    stats = player_stats.merge(roster[["player_id", "team_id"]], on="player_id", suffixes=("", "_roster"))
    games_played = stats.groupby("team_id")["games"].sum(min_count=1).fillna(0)

    teams = team_rows["team_id"].unique()
    rates = {}
    for team in teams:
        members = roster_size.get(team, 0)
        total_games = team_total_games.get(team, 0)
        denominator = members * total_games
        rates[team] = round(games_played.get(team, 0) / denominator, 3) if denominator else 0.0
    return pd.Series(rates, name="participation_rate")


def rank_team_rows(rows: list[dict], rules: dict) -> list[dict]:
    """Official descending criteria; equal tuples share competition rank (1, 1, 3).

    Stable ordering is presentation only. Team ids never decide a winner.
    """
    criteria = rules["ranking_criteria"]
    ordered = sorted(rows, key=lambda row: tuple(-row[key] for key in criteria))
    previous = None
    rank = 0
    result = []
    for position, row in enumerate(ordered, 1):
        key = tuple(row[field] for field in criteria)
        if key != previous:
            rank = position
        result.append({**row, "rank": rank})
        previous = key
    return result


def build_league_table(matches: pd.DataFrame, player_stats: pd.DataFrame, roster: pd.DataFrame) -> list[dict]:
    """Compute each league's ranked table from raw match results.

    One table per league (ranks restart at 1 in each), concatenated in
    sheet order with a `league` column. A league with no completed match
    yet (e.g. next league's fixtures entered ahead of time) has no table.
    """
    records: list[dict] = []
    for league, league_matches in matches.groupby("league", sort=False):
        team_rows = _team_match_rows(league_matches)
        if team_rows.empty:
            continue

        table = team_rows.groupby("team_id").agg(
            played=("team_id", "size"),
            wins=("result", lambda s: (s == "win").sum()),
            draws=("result", lambda s: (s == "draw").sum()),
            losses=("result", lambda s: (s == "loss").sum()),
            goals_for=("goals_for", "sum"),
            goals_against=("goals_against", "sum"),
            points=("points", "sum"),
        )
        table["goals_for"] = table["goals_for"].astype(int)
        table["goals_against"] = table["goals_against"].astype(int)
        table["goal_difference"] = table["goals_for"] - table["goals_against"]
        table["participation_rate"] = _participation_rates(
            team_rows,
            player_stats[player_stats["league"] == league],
            roster[roster["league"] == league],
        )

        table = table.reset_index()
        table.insert(0, "rank", 0)
        table.insert(0, "league", league)
        records.extend(rank_team_rows(table.to_dict(orient="records"), league_rules(league)))

    return records


HISTORY_FIELDS = ["league", "week", "team_id", "rank", "points", "goal_difference", "goals_for", "participation_rate"]


def build_standings_history(matches: pd.DataFrame, player_stats: pd.DataFrame, players: pd.DataFrame) -> list[dict]:
    """The league table as it stood after each week, for the points-race chart.

    For every week that has at least one completed match, rebuild the table
    from scratch with build_league_table (so the official points rule and
    tiebreakers apply unchanged) using only that week and earlier: matches,
    player_stats and therefore participation and the active roster as they
    were then. The last week must equal the real league table — main()
    checks that, so the chart can never drift from the standings.
    """
    played = matches.dropna(subset=["home_score", "away_score"])
    history: list[dict] = []
    for league, league_played in played.groupby("league", sort=False):
        for week in sorted(int(w) for w in league_played["week"].unique()):
            league_matches = matches[(matches["league"] == league) & (matches["week"] <= week)]
            stats = player_stats[(player_stats["league"] == league) & (player_stats["week"] <= week)]
            table = build_league_table(league_matches, stats, build_rosters(stats, players))
            history.extend({**{key: row[key] for key in HISTORY_FIELDS if key != "week"}, "week": week} for row in table)
    return [{key: row[key] for key in HISTORY_FIELDS} for row in history]


def _check_history(history: list[dict], league_table: list[dict]) -> None:
    """Each league's latest history week must match the official table exactly."""
    for league in {row["league"] for row in league_table}:
        rows = [row for row in history if row["league"] == league]
        last = max(row["week"] for row in rows)
        final = {row["team_id"]: row for row in rows if row["week"] == last}
        for official in (row for row in league_table if row["league"] == league):
            mine = final.get(official["team_id"])
            fields = [key for key in HISTORY_FIELDS if key not in ("league", "week")]
            if mine is None or any(mine[key] != official[key] for key in fields):
                raise ValueError(f"standings history for {league} week {last} doesn't match league_table ({official['team_id']})")


# ---------------------------------------------------------------------------
# Match results and upcoming fixtures
# ---------------------------------------------------------------------------


def build_matches(matches: pd.DataFrame) -> list[dict]:
    """All matches (played and upcoming) in sheet order, with a status flag."""
    matches = matches.copy()
    matches["status"] = np.where(matches["home_score"].notna() & matches["away_score"].notna(), "completed", "scheduled")
    matches.loc[matches["cancelled"], "status"] = "cancelled"
    provisional = matches["provisional"].tolist()
    matches = matches.drop(columns=["cancelled", "provisional"])
    matches["date"] = [_week_date(league, int(week)) for league, week in zip(matches["league"], matches["week"])]
    # Scores come in as float64 (the column holds NaN for upcoming fixtures);
    # cast the played ones to int so completed matches show whole numbers.
    matches["home_score"] = matches["home_score"].astype("Int64")
    matches["away_score"] = matches["away_score"].astype("Int64")
    # `provisional` only where true, so files from confirmed weeks read as before.
    return [{**row, "provisional": True} if flag else row for row, flag in zip(matches.to_dict(orient="records"), provisional)]


def build_goal_events(
    goal_events: pd.DataFrame,
    player_stats: pd.DataFrame,
    matches: pd.DataFrame,
    players: pd.DataFrame,
) -> list[dict]:
    """One row per goal, in match then minute order, with ids instead of names.

    This is the only generated file with *per-goal* detail. Weeks recorded
    as weekly totals (all of FA26-L1) simply have no rows here, and a league
    that started before minutes were written down has `minute: null` - any
    reader has to cope with both.

    `team_id` is the team whose score the goal put up, which for an own goal
    is the *other* team: `scorer_team_id` is always the team the scorer
    actually played for that week (from their player_stats row), so the two
    differ exactly when `own_goal` is true. Keeping both means nothing
    downstream has to re-derive the own-goal rule.
    """
    events = goal_events.dropna(subset=["match_id", "scorer"]).copy()
    if events.empty:
        return []
    keys = events["match_id"].apply(_event_key)
    events = events[keys.notna()].copy()
    if events.empty:
        return []
    keys = keys[keys.notna()]
    events["league"] = keys.apply(lambda key: key[0])
    events["week"] = keys.apply(lambda key: key[1])

    player_ids = dict(zip(players["player"], players["player_id"]))
    # (league, week, player_id) -> the team they played for that week.
    weekly_team = {
        (league, int(week), player_id): team_id
        for league, week, player_id, team_id in zip(
            player_stats["league"], player_stats["week"], player_stats["player_id"], player_stats["team_id"]
        )
    }
    sides = {
        match_id: (home, away)
        for match_id, home, away in zip(matches["match_id"], matches["home_team_id"], matches["away_team_id"])
    }

    rows = []
    for _, event in events.iterrows():
        league, week = event["league"], int(event["week"])
        scorer_id = player_ids.get(event["scorer"])
        if scorer_id is None:
            # resolve_ids already fails the run on an unknown name in
            # matches/player_stats; goal_events is checked by validate_data.py.
            continue
        own_goal = str(event["own_goal"]).strip().upper() == "Y"
        scorer_team_id = weekly_team.get((league, week, scorer_id))
        credited = scorer_team_id
        if own_goal:
            home, away = sides.get(event["match_id"], (None, None))
            credited = away if scorer_team_id == home else home if scorer_team_id == away else None
        assist = event.get("assist")
        minute = event.get("minute")
        row = {
            "league": league,
            "week": week,
            "match_id": event["match_id"],
            "minute": None if pd.isna(minute) else int(minute),
            "scorer_id": scorer_id,
            "assist_id": None if pd.isna(assist) else player_ids.get(assist),
            "own_goal": own_goal,
            "team_id": credited,
            "scorer_team_id": scorer_team_id,
        }
        # Seconds since kick-off, only for goals timed by the admin page's
        # match clock (D1; the Sheet has no such column). Left out otherwise,
        # so the Sheet era's file is unchanged; readers treat it as optional.
        elapsed = event.get("elapsed_s")
        if elapsed is not None and not pd.isna(elapsed):
            row["elapsed_s"] = int(elapsed)
        rows.append(row)
    # Match order, then minute - an unrecorded minute sorts to the end of its
    # match rather than to the front, so a half-filled match still reads right.
    rows.sort(key=lambda row: (row["league"], row["week"], row["match_id"], row["minute"] is None, row["minute"] or 0,
                               row.get("elapsed_s", 0)))
    _tag_goal_roles(rows, matches)
    return rows


def _tag_goal_roles(rows: list[dict], matches: pd.DataFrame) -> None:
    """Add `roles` to each goal: what it did to the score, in place.

    Replaying a match's goals in order says more than counting them. The four
    roles, none exclusive (a 1-0 match's only goal is both an opener and the
    winner):

    - `opener`    the first goal of the match
    - `equalizer` levelled the score for a team that was behind
    - `comeback`  put a team that was behind in front
    - `winner`    the goal the winning team was never caught after - the
                  (loser's final score + 1)-th goal they scored. It needs the
                  final score, so it only exists on a completed match that
                  wasn't drawn.

    A match whose goals aren't all timed can't be replayed in order, so every
    goal in it gets an empty list rather than a guessed order. **Own goals
    take part in the score but are never credited to the scorer** - the roles
    are tagged on them (the match's score has to move) and the per-player
    counts skip them, the same way own goals stay out of a player's goals.
    """
    info = {
        match_id: (home_id, away_id, home_score, away_score)
        for match_id, home_id, away_id, home_score, away_score in zip(
            matches["match_id"], matches["home_team_id"], matches["away_team_id"],
            matches["home_score"], matches["away_score"],
        )
    }
    by_match: dict[str, list[dict]] = {}
    for row in rows:
        row["roles"] = []
        by_match.setdefault(row["match_id"], []).append(row)

    for match_id, goals in by_match.items():
        if match_id not in info or any(goal["minute"] is None or goal["team_id"] is None for goal in goals):
            continue
        home_id, away_id, home_score, away_score = info[match_id]
        # The winning team's nth goal, where n = the loser's final score + 1.
        winning_team, winning_index = None, None
        if not (pd.isna(home_score) or pd.isna(away_score)) and home_score != away_score:
            home_won = home_score > away_score
            winning_team = home_id if home_won else away_id
            winning_index = int(away_score if home_won else home_score) + 1

        tally = {home_id: 0, away_id: 0}
        trailed: set[str] = set()
        for goal in goals:
            team = goal["team_id"]
            if team not in tally:
                continue  # a goal credited to neither side of this match
            other_team = away_id if team == home_id else home_id
            before, against = tally[team], tally[other_team]
            after = before + 1
            roles = []
            if before == 0 and against == 0:
                roles.append("opener")
            elif before < against and after == against:
                roles.append("equalizer")
            elif after > against and team in trailed:
                roles.append("comeback")
            if team == winning_team and after == winning_index:
                roles.append("winner")
            goal["roles"] = roles
            tally[team] = after
            # Whoever is behind now has trailed in this match, which is what
            # makes a later go-ahead goal a comeback rather than just a lead.
            if tally[home_id] < tally[away_id]:
                trailed.add(home_id)
            elif tally[away_id] < tally[home_id]:
                trailed.add(away_id)


def build_week_summaries(matches: pd.DataFrame) -> list[dict]:
    """Each team's W/D/L and points for a single league week, for the results cards.

    Reuses `_team_match_rows`, which already applies the same points rule as
    the league table, so this can't drift out of sync with it. Weeks with no
    completed matches simply produce no rows here.
    """
    team_rows = _team_match_rows(matches)
    summary = team_rows.groupby(["league", "week", "team_id"], as_index=False).agg(
        wins=("result", lambda s: int((s == "win").sum())),
        draws=("result", lambda s: int((s == "draw").sum())),
        losses=("result", lambda s: int((s == "loss").sum())),
        points=("points", "sum"),
    )
    league_order = {league: index for index, league in enumerate(dict.fromkeys(matches["league"]))}
    summary = summary.sort_values(
        by=["league", "week", "points"],
        ascending=[True, True, False],
        key=lambda column: column.map(league_order) if column.name == "league" else column,
    )
    return summary.to_dict(orient="records")


# ---------------------------------------------------------------------------
# Player leaderboard
# ---------------------------------------------------------------------------


GAMES_PER_WEEK = 6  # a player who attends every game in a week racks up 6 games


def _player_slug(name: str) -> str:
    """URL slug for a player, used in /players/<slug> links (the `id` field
    in player_leaderboard.json / player_profiles.json).

    Not the same thing as player_id (the players tab's P001, ...), which is
    the player's identity in the data: this is only the public URL. Player
    names are Korean and shouldn't end up raw in a URL, so this hashes the
    name into a short stable slug instead. It's deterministic (same name ->
    same slug every regen), which keeps existing links and
    player-photos.json keys working. A player already on the site keeps
    their slug when their name is corrected: use _player_slugs.
    """
    return hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]


def _player_slugs(players: pd.DataFrame) -> dict[str, str]:
    """player_id -> URL slug: the one the site already uses (the committed
    player_profiles.json), else the name's hash. So correcting a name never
    moves a player's page, photo or share card. Someone new who gets a name
    another player used to have is hashed with their player_id instead."""
    path = DATA_DIR / "player_profiles.json"
    published = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    slugs = {p["player_id"]: p["id"] for p in published}
    used = set(slugs.values())
    for player_id, name in zip(players["player_id"], players["player"]):
        if player_id not in slugs:
            slug = _player_slug(name)
            slugs[player_id] = _player_slug(f"{name} {player_id}") if slug in used else slug
            used.add(slugs[player_id])
    return slugs


def build_leaderboard(player_stats: pd.DataFrame, players: pd.DataFrame) -> list[dict]:
    """Per-league totals per player, ranked by attacking output.

    One row per (league, player) — nothing is summed across leagues, and
    ranks restart at 1 in each. Within a league it's still one row per
    player even if they changed teams partway through (see
    build_player_profiles's _team_segments for the full history) —
    grouping by player alone, not by (player, team), so a mid-league move
    doesn't split someone's totals across two rows. The Team column shows
    their *current* team in that league (from their most recent week's
    row), matching how build_player_profiles picks current_team.

    We deliberately don't rank by a per-game rate: missing a week means a
    player skipped attendance, which a per-game average would reward rather
    than penalize. Instead the ranking is attacking_points -> goals ->
    assists -> attendance (more weeks attended wins ties), all on raw
    totals. Attendance itself is reported alongside as a secondary, human
    -readable stat ("weeks attended / weeks played so far").
    """
    statuses = players.set_index("player_id")["status"]
    names = players.set_index("player_id")["player"]
    slugs = _player_slugs(players)

    records: list[dict] = []
    for league, league_stats in player_stats.groupby("league", sort=False):
        league_stats = league_stats.fillna({"games": 0, "goals": 0, "assists": 0})

        current_team = league_stats.sort_values("week").groupby("player_id")["team_id"].last()

        totals = league_stats.groupby("player_id", as_index=False).agg(
            goals=("goals", "sum"), assists=("assists", "sum")
        )
        totals["team_id"] = totals["player_id"].map(current_team)
        totals["status"] = totals["player_id"].map(statuses).fillna("active")

        totals["goals"] = totals["goals"].astype(int)
        totals["assists"] = totals["assists"].astype(int)
        totals["attacking_points"] = totals["goals"] + totals["assists"]
        rows_of = dict(tuple(league_stats.groupby("player_id")))
        totals["weeks_attended"] = [_weeks_attended(rows_of[p]) for p in totals["player_id"]]
        totals["weeks_played"] = [_weeks_played(league_stats, rows_of[p]) for p in totals["player_id"]]
        totals["id"] = totals["player_id"].map(slugs)

        # Full ties fall back to name order (display only, not a real tiebreaker).
        totals["_name"] = totals["player_id"].map(names)
        totals = (
            totals.sort_values(
                by=["attacking_points", "goals", "assists", "weeks_attended", "_name"],
                ascending=[False, False, False, False, True],
            )
            .drop(columns=["_name"])
            .reset_index(drop=True)
        )
        totals.insert(0, "rank", range(1, len(totals) + 1))
        totals.insert(0, "league", league)
        records.extend(totals.to_dict(orient="records"))

    return records


# ---------------------------------------------------------------------------
# Player profiles
# ---------------------------------------------------------------------------

# This is a friendly club site, not a scouting report: profiles celebrate
# every player, so there are deliberately no overall ratings, scores, or
# rankings here (that's what player_leaderboard.json is for). Everything
# below is either a league stat, a single positive play-style tag, or a
# badge — every player ends up with exactly one tag and at least one badge
# per league (see the "Team Player" / "squad_member" fallbacks). All of it
# is computed per league; nothing carries over between leagues.

# --- Play-style tag thresholds -------------------------------------------
# Exactly one tag per player. Players with enough attacking points get an
# attacking style; everyone else gets the role of their primary position,
# so nobody is left with a generic label. Goalkeepers are always "Black
# Spider", whatever their numbers.
TAG_MIN_ATTACKING_POINTS = 2  # goals + assists needed for an attacking-style tag
FINISHER_GOAL_MARGIN = 2  # goals must lead assists by at least this much
PLAYMAKER_ASSIST_MARGIN = 2  # assists must lead goals by at least this much

POSITION_TAGS = {"DF": "Rock", "MF": "Engine", "FW": "Target Man"}
GOALKEEPER_TAG = "Black Spider"
FALLBACK_TAG = "Team Player"  # only if a player has no primary position on the sheet yet

# --- Badge thresholds ------------------------------------------------------
# Tiers (common / rare / legendary) are display metadata and live with the
# labels in src/lib/players.ts (BADGES).
ON_FIRE_POINTS = 3  # attacking points in a single week
GAME_CHANGER_GOALS = 2  # ...and GAME_CHANGER_ASSISTS, both in the same week
GAME_CHANGER_ASSISTS = 2
CRACK_POINTS = 2  # attacking points in each of two consecutive attended weeks
FOX_IN_THE_BOX_GOALS = 5  # goals in the league
DELIVERY_SERVICE_ASSISTS = 5  # assists in the league
MAESTRO_ASSISTS = 3  # assists in a single week
THE_WALL_CLEAN_SHEETS = 3  # team clean sheets in a single week
GREAT_WALL_CLEAN_SHEETS = 5  # team clean sheets in a single week (Legendary)
BRACE_GOALS = 2  # goals in a single *match* (needs goal_events, so FA26-L2 onward)
HAT_TRICK_GOALS = 3  # goals in a single match (also counts as a Brace)
POKER_GOALS = 4  # goals in a single match (Icon; also counts as Hat-trick and Brace)
OWN_GOAL_AWARD_MIN = 1  # 1+ own goal in the league
GOAL_MILESTONE_STEP = 100  # History Maker: scorer of KICKS' 100th, 200th, ... all-time goal

DEFENSIVE_POSITIONS = {"DF", "GK"}

# Step-up badges: a player keeps only the highest step they reached, so one
# achievement doesn't fill a card several times over. Lowest step first.
# Keep in sync with BADGE_LADDERS in src/lib/players.ts.
BADGE_LADDERS = [
    ["off_the_mark", "fox_in_the_box"],
    ["provider", "delivery_service"],
    ["brace", "hat_trick", "poker"],
    ["clean_sheet", "the_wall", "great_wall"],
]


def _highest_steps(badges: list[str]) -> list[str]:
    """Drops every badge that a higher step of the same ladder replaces."""
    replaced = set()
    for ladder in BADGE_LADDERS:
        reached = [key for key in ladder if key in badges]
        replaced.update(reached[:-1])
    return [key for key in badges if key not in replaced]


def _avatar_initials(name: str) -> str:
    """Initials shown on the card in place of a photo.

    For a 3+ character Korean name, the last two characters read as the
    person's given name (e.g. 이종호 -> 종호); a 2-character name is short
    enough to show in full. A real photo can replace this later per player
    without touching this logic - see src/data/player-photos.json, which
    is hand-edited and looked up separately at render time.
    """
    return name if len(name) <= 2 else name[-2:]


def _team_segments(rows: pd.DataFrame) -> list[dict]:
    """Collapse a player's week-by-week rows into contiguous team spans.

    Almost always a single span (their one team all season). Merges
    consecutive weeks with the same team so a mid-season move shows up as
    exactly one extra span rather than one row per week.
    """
    rows = rows.sort_values("week")
    segments: list[dict] = []
    for _, row in rows.iterrows():
        week, team_id = int(row["week"]), row["team_id"]
        if segments and segments[-1]["team_id"] == team_id:
            segments[-1]["to_week"] = week
        else:
            segments.append({"team_id": team_id, "from_week": week, "to_week": week})
    return segments


def _personal_best_week(rows: pd.DataFrame) -> dict | None:
    """The player's highest attacking-points week, or None if they never
    had one (no goals or assists all season) — nothing to celebrate yet,
    so we skip it rather than spotlight a 0-0 week."""
    weekly = rows.assign(attacking_points=rows["goals"] + rows["assists"])
    best = weekly.loc[weekly["attacking_points"].idxmax()]
    if best["attacking_points"] <= 0:
        return None
    return {
        "week": int(best["week"]),
        "goals": int(best["goals"]),
        "assists": int(best["assists"]),
        "attacking_points": int(best["attacking_points"]),
    }


def _play_style_tag(goals: int, assists: int, primary_position: str | None) -> str:
    """One positive play-style tag — see the thresholds above for the rules."""
    if primary_position == "GK":
        return GOALKEEPER_TAG
    if goals + assists >= TAG_MIN_ATTACKING_POINTS:
        if goals >= assists + FINISHER_GOAL_MARGIN:
            return "Finisher"
        if assists >= goals + PLAYMAKER_ASSIST_MARGIN:
            return "Playmaker"
        return "All-Rounder"
    return POSITION_TAGS.get(primary_position, FALLBACK_TAG)


def _has_crack_streak(rows: pd.DataFrame) -> bool:
    """Two consecutive league weeks, both attended, with CRACK_POINTS+ attacking
    points in each. A missed week in between breaks the streak."""
    attended = rows[rows["games"] > 0]
    points = dict(zip(attended["week"].astype(int), attended["goals"] + attended["assists"]))
    return any(points[week] >= CRACK_POINTS and points.get(week + 1, 0) >= CRACK_POINTS for week in points)


def _badges(
    rows: pd.DataFrame,
    *,
    primary_position: str | None,
    max_match_goals: int,
    goal_roles: dict[str, int],
    team_weeks: dict[tuple[int, str], list[tuple[int, int, str]]],
    champion_teams: set[str],
    champion: bool,
    top_scorer: bool,
    league_awards: set[str],
    weeks_played: int,
    moved_teams: bool,
) -> list[str]:
    """Every badge a player has earned in one league (a player can have many).

    Badge keys are looked up for their label/description/icon/tier in
    src/lib/players.ts (BADGES) — add a badge in both places if you add a
    new one here. "squad_member" is a guaranteed fallback, not one of the
    achievements: if nothing else triggered, everyone still gets a
    positive badge on their card.

    `rows` is the player's player_stats rows for this league — one per week
    from the week they joined (absent weeks are rows with games = 0).
    `top_scorer` = first in the league's attacking-points ranking (see
    _top_attackers); `league_awards` = the end-of-league awards this player
    won ("golden_boot" / "playmaker_award", see _league_award_winners);
    `weeks_played` = weeks the league has had so far.
    `team_weeks` is _team_weeks for this league and `champion_teams` the
    league's champion(s) (empty until it finishes) — both feed the defender
    badges (see _defender_badges).
    `back_to_back` is added afterwards in build_player_profiles, since it
    needs the player's other leagues.
    """
    attended = rows[rows["games"] > 0]
    weekly_points = attended["goals"] + attended["assists"]
    goals, assists = int(rows["goals"].sum()), int(rows["assists"].sum())
    own_goals = int(rows["own_goals"].sum())

    badges = []
    # Icon — "???"-locked on the site until someone earns one
    if champion and top_scorer:
        badges.append("goat")
    if max_match_goals >= POKER_GOALS:
        badges.append("poker")
    # Common
    if goals >= 1:
        badges.append("off_the_mark")
    if assists >= 1:
        badges.append("provider")
    if not attended.empty and len(attended) == int((rows["full_games"] > 0).sum()):
        badges.append("iron_man")
    # Rare
    if (weekly_points >= ON_FIRE_POINTS).any():
        badges.append("on_fire")
    if primary_position == "DF" and goals + assists >= 1:
        badges.append("libero")
    if champion:
        badges.append("champion")
    if max_match_goals >= BRACE_GOALS:
        badges.append("brace")
    # Both need goal minutes, so like Brace they start in FA26-L2.
    if goal_roles.get("comeback", 0) >= 1:
        badges.append("comeback_king")
    if goal_roles.get("late_winner", 0) >= 1:
        badges.append("late_winner")
    # Legendary — the league awards first, right after Champion on the site
    badges.extend(badge for badge in ("golden_boot", "playmaker_award") if badge in league_awards)
    if ((attended["goals"] >= GAME_CHANGER_GOALS) & (attended["assists"] >= GAME_CHANGER_ASSISTS)).any():
        badges.append("game_changer")
    if _has_crack_streak(rows):
        badges.append("crack")
    if goals >= FOX_IN_THE_BOX_GOALS:
        badges.append("fox_in_the_box")
    if (attended["assists"] >= MAESTRO_ASSISTS).any():
        badges.append("maestro")
    if assists >= DELIVERY_SERVICE_ASSISTS:
        badges.append("delivery_service")
    if max_match_goals >= HAT_TRICK_GOALS:
        badges.append("hat_trick")
    if primary_position in DEFENSIVE_POSITIONS:
        badges.extend(_defender_badges(attended, primary_position, team_weeks, champion_teams))
    # Just for fun — the club tracks an own-goal award, and a mid-league move
    # is part of a player's story. Neither is a real "achievement".
    if own_goals >= OWN_GOAL_AWARD_MIN:
        badges.append("own_goal_award")
    if moved_teams:
        badges.append("journeyman")
    badges = _highest_steps(badges)
    if not badges:
        badges.append("squad_member")
    return badges


def _positions_for(player_id: str, positions: pd.DataFrame) -> list[str]:
    """A player's positions, primary first, skipping any that are blank.

    Positions are a property of the player (not of a league), so they come
    straight from the players tab rather than from player_stats.
    """
    if player_id not in positions.index:
        return []
    row = positions.loc[player_id]
    return [value for value in (row["primary_position"], row["secondary_position"]) if not pd.isna(value)]


def _team_weeks(matches: pd.DataFrame) -> dict[str, dict[tuple[int, str], list[tuple[int, int, str]]]]:
    """Per league: (week, team_id) -> that team's played games that week, as
    (goals_for, goals_against, opponent_id). Feeds the defender badges."""
    team_rows = _team_match_rows(matches)
    weeks: dict[str, dict[tuple[int, str], list[tuple[int, int, str]]]] = {}
    for row in team_rows.itertuples(index=False):
        games = weeks.setdefault(row.league, {}).setdefault((int(row.week), row.team_id), [])
        games.append((int(row.goals_for), int(row.goals_against), row.opponent_id))
    return weeks


def _defender_badges(
    attended: pd.DataFrame,
    primary_position: str | None,
    team_weeks: dict[tuple[int, str], list[tuple[int, int, str]]],
    champion_teams: set[str],
) -> list[str]:
    """Badges for a DF/GK, earned through their team's defending in the weeks
    they actually played (a week they missed never counts for them).

    Common: Clean Sheet (any team clean sheet), Number 1 (primary position GK).
    Rare: Giant Killer (a clean sheet against the finished league's champion,
    own team not champion), The Wall (THE_WALL_CLEAN_SHEETS+ clean sheets in
    a week).
    Legendary: Great Wall (GREAT_WALL_CLEAN_SHEETS+ clean sheets in a week).
    Clean Sheet / The Wall / Great Wall are one ladder (see BADGE_LADDERS).
    """
    if attended.empty:
        return []
    played = {
        int(week): (team_id, team_weeks.get((int(week), team_id), []))
        for week, team_id in zip(attended["week"], attended["team_id"])
    }
    weekly_clean = {week: sum(1 for _, against, _ in games if against == 0) for week, (_, games) in played.items()}
    all_games = [(team_id, game) for team_id, games in played.values() for game in games]

    badges = []
    # Common
    if any(weekly_clean.values()):
        badges.append("clean_sheet")
    if primary_position == "GK":
        badges.append("number_one")
    # Rare
    if any(
        against == 0 and opponent in champion_teams and team_id not in champion_teams
        for team_id, (_, against, opponent) in all_games
    ):
        badges.append("giant_killer")
    if any(count >= THE_WALL_CLEAN_SHEETS for count in weekly_clean.values()):
        badges.append("the_wall")
    # Legendary
    if any(count >= GREAT_WALL_CLEAN_SHEETS for count in weekly_clean.values()):
        badges.append("great_wall")
    return badges


def _finished_leagues(matches: pd.DataFrame) -> set[str]:
    """Leagues with nothing left to play: every fixture has a score or was cancelled,
    and at least one was played (same rule as isLeagueFinished in src/lib/finale.ts)."""
    return {
        league
        for league, league_matches in matches.groupby("league")
        if is_settled(league_matches) and league_matches["home_score"].notna().any()
    }


def _champions(matches: pd.DataFrame, league_table: list[dict]) -> dict[str, set[str]]:
    """Champion team_id(s) per *finished* league — every fixture has a score.

    Co-champions are possible in principle (a full tie on every ranking
    criterion shares rank 1). A league still in progress has no champion.
    """
    finished = _finished_leagues(matches)
    champions: dict[str, set[str]] = {}
    for row in league_table:
        if row["league"] in finished and row["rank"] == 1:
            champions.setdefault(row["league"], set()).add(row["team_id"])
    return champions


def _league_award_winners(
    player_stats: pd.DataFrame, matches: pd.DataFrame, statuses: pd.Series
) -> dict[str, dict[str, set[str]]]:
    """Golden Boot (most goals) and Playmaker Award (most assists) winners per
    *finished* league: {league: {"golden_boot": {...}, "playmaker_award": {...}}}.

    Mirrors getLeagueFinale in src/lib/finale.ts, so the badge always goes to
    the same people the homepage banner and Hall of Fame name: ties share the
    award, nobody wins with 0, and a player marked inactive only counts if
    they have a row in the league's last week (isShownInLeague).
    """
    finished = _finished_leagues(matches)
    awards: dict[str, dict[str, set[str]]] = {}
    for league, league_stats in player_stats.groupby("league", sort=False):
        if league not in finished:
            continue
        last_week = league_stats["week"].max()
        finished_last_week = set(league_stats.loc[league_stats["week"] == last_week, "player_id"])
        totals = league_stats.groupby("player_id")[["goals", "assists"]].sum()
        shown = [
            player_id
            for player_id in totals.index
            if statuses.get(player_id, "active") != "inactive" or player_id in finished_last_week
        ]
        totals = totals.loc[shown]
        awards[league] = {}
        for badge, stat in (("golden_boot", "goals"), ("playmaker_award", "assists")):
            best = totals[stat].max() if not totals.empty else 0
            awards[league][badge] = set(totals.index[totals[stat] == best]) if best > 0 else set()
    return awards


def _top_attackers(player_stats: pd.DataFrame) -> dict[str, set[str]]:
    """player_id(s) first in each league's attacking-points ranking, for GOAT.

    Same order as the leaderboard (attacking points -> goals -> assists), but
    without its attendance and name-order fallbacks: a player still level on
    all three shares first place, so a tie on the pitch is never settled by
    who turned up more often.
    """
    top: dict[str, set[str]] = {}
    for league, league_stats in player_stats.groupby("league", sort=False):
        totals = league_stats.groupby("player_id")[["goals", "assists"]].sum()
        keys = list(zip(totals["goals"] + totals["assists"], totals["goals"], totals["assists"]))
        best = max(keys)
        top[league] = {player_id for player_id, key in zip(totals.index, keys) if key == best}
    return top


def _max_match_goals(goal_events: pd.DataFrame, player_ids: dict[str, str]) -> dict[tuple[str, str], int]:
    """(league, player_id) -> most goals that player scored in one match.

    Only goal_events has per-match detail, so this is empty for weeks that
    were recorded as weekly totals (all of FA26-L1): Brace and Hat-trick
    can't be awarded there. Own goals don't count.
    """
    events = goal_events.dropna(subset=["match_id", "scorer"]).copy()
    if events.empty:
        return {}
    events = events[events["own_goal"].astype(str).str.strip().str.upper() != "Y"]
    keys = events["match_id"].apply(_event_key)
    events = events[keys.notna()].copy()
    if events.empty:
        return {}
    events["league"] = keys[keys.notna()].apply(lambda key: key[0])
    events["player_id"] = events["scorer"].map(player_ids)
    per_match = events.dropna(subset=["player_id"]).groupby(["league", "player_id", "match_id"]).size()
    return {key: int(value) for key, value in per_match.groupby(level=[0, 1]).max().items()}


# A winning goal from this minute on is a "late winner" badge.
LATE_WINNER_FROM_MINUTE = 10

GOAL_ROLES = ("opener", "equalizer", "comeback", "winner")



def _goal_role_counts(goal_rows: list[dict]) -> dict[tuple[str, str], dict[str, int]]:
    """(league, player_id) -> how many of each role that player's goals had.

    Built from `build_goal_events` output, so it covers only leagues with
    per-goal records and fully timed matches (see `_tag_goal_roles`); a
    player with none simply has no entry. **Own goals are skipped
    entirely** - they move the score, but putting one into your own net
    isn't an opener or a winner you get credit for, the same reason own
    goals stay out of a player's `goals`.

    Only the badges read this now: "scored a comeback goal" is true whether
    or not that goal was also the winner, so every role each goal held is
    counted. **No count of these belongs on a profile.** Counting every role
    makes a two-goal player read as three; counting one role per goal hides
    that a player's three goals were all openers. Both were shipped and both
    were reported. The page lists the goals instead - see
    src/lib/goal-roles.ts.

    `late_winner` isn't a role of its own, it's a winner late in the match -
    kept here so the badge doesn't have to re-read the events.
    """
    counts: dict[tuple[str, str], dict[str, int]] = {}
    for goal in goal_rows:
        if goal["own_goal"] or not goal["roles"]:
            continue
        key = (goal["league"], goal["scorer_id"])
        tally = counts.setdefault(key, {role: 0 for role in GOAL_ROLES} | {"late_winner": 0})
        for role in goal["roles"]:
            tally[role] += 1
        if "winner" in goal["roles"] and goal["minute"] >= LATE_WINNER_FROM_MINUTE:
            tally["late_winner"] += 1
    return counts


def _league_section(
    league: str,
    rows: pd.DataFrame,
    weeks_played: int,
    *,
    primary_position: str | None,
    max_match_goals: int,
    goal_roles: dict[str, int],
    team_weeks: dict[tuple[int, str], list[tuple[int, int, str]]],
    champion_teams: set[str],
    top_scorer: bool,
    league_awards: set[str],
) -> dict:
    """One player's profile for a single league (stats, tag, badges)."""
    rows = rows.sort_values("week")
    goals = int(rows["goals"].sum())
    assists = int(rows["assists"].sum())
    weeks_attended = _weeks_attended(rows)

    segments = _team_segments(rows)
    current_team_id = segments[-1]["team_id"]

    return {
        "league": league,
        "current_team_id": current_team_id,
        "team_history": segments[:-1],
        "season_totals": {
            "goals": goals,
            "assists": assists,
            "attacking_points": goals + assists,
            "weeks_attended": weeks_attended,
            "weeks_played": weeks_played,
        },
        "weekly_stats": [
            {
                "week": int(row["week"]),
                "team_id": row["team_id"],
                "games": int(row["games"]),
                "goals": int(row["goals"]),
                "assists": int(row["assists"]),
                # Kept apart from goals, as everywhere; read only by the
                # career timeline's "first own goal" line.
                "own_goals": int(row["own_goals"]),
                # Only there when every match of their team was cancelled: not an absence.
                **({"cancelled": True} if row["full_games"] == 0 else {}),
            }
            for _, row in rows.iterrows()
        ],
        "personal_best_week": _personal_best_week(rows),
        "play_style_tag": _play_style_tag(goals, assists, primary_position),
        "badges": _badges(
            rows,
            primary_position=primary_position,
            max_match_goals=max_match_goals,
            goal_roles=goal_roles,
            team_weeks=team_weeks,
            champion_teams=champion_teams,
            champion=current_team_id in champion_teams,
            top_scorer=top_scorer,
            league_awards=league_awards,
            weeks_played=weeks_played,
            moved_teams=len(segments) > 1,
        ),
    }


def _milestone_scorers(matches: pd.DataFrame, goal_rows: list[dict]) -> set[tuple[str, str]]:
    """(league, player_id) of everyone who scored a KICKS milestone goal - the
    100th, 200th, ... goal across all leagues - for the History Maker badge.

    Same count as the homepage goal counter (src/lib/goals.ts milestoneScorer):
    completed matches in date order (match_id breaks ties), then the goals of
    the match that crossed the milestone in minute order. A milestone is
    skipped when it can't be told for certain: that match has no per-goal
    rows with minutes (weekly-total leagues), its rows don't add up to the
    score, two goals share the minute, or it was an own goal.
    """
    played = matches[matches["home_score"].notna() & matches["away_score"].notna()].copy()
    played["date"] = [_week_date(league, int(week)) for league, week in zip(played["league"], played["week"])]
    played = played.sort_values(["date", "match_id"])
    by_match: dict[str, list[dict]] = {}
    for goal in goal_rows:
        by_match.setdefault(goal["match_id"], []).append(goal)

    scorers: set[tuple[str, str]] = set()
    before = 0
    for match in played.itertuples(index=False):
        in_match = int(match.home_score) + int(match.away_score)
        first, last = before + 1, before + in_match
        before = last
        milestones = [n for n in range(first, last + 1) if n % GOAL_MILESTONE_STEP == 0]
        if not milestones:
            continue
        events = by_match.get(match.match_id, [])
        if len(events) != in_match or any(goal["minute"] is None for goal in events):
            continue
        events = sorted(events, key=lambda goal: goal["minute"])
        for milestone in milestones:
            goal = events[milestone - first]
            same_minute = sum(other["minute"] == goal["minute"] for other in events)
            if same_minute == 1 and not goal["own_goal"] and goal["scorer_id"]:
                scorers.add((match.league, goal["scorer_id"]))
    return scorers


def build_player_profiles(
    player_stats: pd.DataFrame,
    players: pd.DataFrame,
    league_order: list[str],
    matches: pd.DataFrame,
    league_table: list[dict],
    goal_events: pd.DataFrame,
    goal_rows: list[dict],
) -> list[dict]:
    """One celebratory profile per player who has recorded stats in any league.

    A profile has one section per league the player has played in
    (`leagues`, newest first) — stats, play-style tag and badges are all
    per league, never combined. There is deliberately no top-level copy of
    "the current league's" fields: which league a page shows is the page's
    decision (the site's latest league, or a specific one), not whichever
    one this player happened to play last.

    Players who haven't played a single game yet (sheet status "new", no
    rows in player_stats) don't have anything to show on a card - they'll
    get one automatically once their first week of stats is entered.

    `matches` and `league_table` feed the team-based badges (the defender
    badges, Champion, GOAT) and tell which leagues are finished (Golden
    Boot, Playmaker Award); `goal_events` (still name-based) feeds the per-match
    ones (Brace, Hat-trick, Poker); `goal_rows` is `build_goal_events`
    output, already resolved to ids, and feeds the two badges that read goal
    roles (Comeback King, Late Winner). The roles themselves reach the site
    on `goal_events.json`, not through a profile. Back-to-Back and History Maker
    look across leagues: Back-to-Back is champion of two leagues in a row
    (consecutive in `league_order`), awarded in the second one; History Maker
    is scoring a club milestone goal (see _milestone_scorers).
    """
    league_rows = dict(tuple(player_stats.groupby("league")))
    player_stats = player_stats.fillna({"games": 0, "goals": 0, "assists": 0, "own_goals": 0})
    by_id = players.set_index("player_id")
    positions = by_id[["primary_position", "secondary_position"]]
    slugs = _player_slugs(players)
    statuses = by_id["status"].dropna()
    league_rank = {league: index for index, league in enumerate(league_order)}

    team_weeks = _team_weeks(matches)
    champions = _champions(matches, league_table)
    top_attackers = _top_attackers(player_stats)
    award_winners = _league_award_winners(player_stats, matches, statuses)
    max_match_goals = _max_match_goals(goal_events, dict(zip(players["player"], players["player_id"])))
    goal_roles = _goal_role_counts(goal_rows)
    milestone_scorers = _milestone_scorers(matches, goal_rows)

    profiles = []
    for player_id, player_rows in player_stats.groupby("player_id"):
        name = by_id.at[player_id, "player"]
        player_positions = _positions_for(player_id, positions)
        primary_position = player_positions[0] if player_positions else None
        sections = [
            _league_section(
                league,
                rows,
                _weeks_played(league_rows[league], rows),
                primary_position=primary_position,
                max_match_goals=max_match_goals.get((league, player_id), 0),
                goal_roles=goal_roles.get((league, player_id), {}),
                team_weeks=team_weeks.get(league, {}),
                champion_teams=champions.get(league, set()),
                top_scorer=player_id in top_attackers.get(league, set()),
                league_awards={
                    badge for badge, winners in award_winners.get(league, {}).items() if player_id in winners
                },
            )
            for league, rows in player_rows.groupby("league", sort=False)
        ]
        sections.sort(key=lambda section: league_rank[section["league"]], reverse=True)
        won = {section["league"] for section in sections if "champion" in section["badges"]}
        for section in sections:
            rank = league_rank[section["league"]]
            if section["league"] in won and rank > 0 and league_order[rank - 1] in won:
                section["badges"].insert(0, "back_to_back")
            # Just for fun, like Own Goal Award: being the one who happened to
            # score a round-number goal. Needs every league's matches, so it's
            # added here rather than in _badges.
            if (section["league"], player_id) in milestone_scorers:
                if section["badges"] == ["squad_member"]:
                    section["badges"] = []
                section["badges"].append("history_maker")

        profiles.append(
            {
                "id": slugs[player_id],
                "player_id": player_id,
                "name": name,
                "avatar_initials": _avatar_initials(name),
                "positions": player_positions,
                "status": statuses.get(player_id, "active"),
                "leagues": sections,
            }
        )

    profiles.sort(key=lambda p: p["name"])
    return profiles


# ---------------------------------------------------------------------------
# Leagues (teams, colors, which one is latest)
# ---------------------------------------------------------------------------


def build_leagues(teams: pd.DataFrame, matches: pd.DataFrame) -> list[dict]:
    """The list of leagues, in teams-tab order, each with its teams and rules.

    "latest" is the most recent league that has at least one completed
    match — not just the most recent one on the teams tab — so the site
    keeps showing the current league until the next one's first game is
    actually played, even if its teams and fixtures are entered early.
    """
    order = list(dict.fromkeys(teams["league"]))
    started = set(matches.dropna(subset=["home_score", "away_score"])["league"])
    latest = next((league for league in reversed(order) if league in started), order[-1])

    leagues = []
    for league in order:
        league_teams = teams[teams["league"] == league]
        leagues.append(
            {
                "id": league,
                "latest": league == latest,
                "started": league in started,
                "rules": league_rules(league),
                "teams": [
                    {
                        "team_id": row["team_id"],
                        "name": row["team_name"],
                        "color": None if pd.isna(row["color"]) else str(row["color"]).strip(),
                    }
                    for _, row in league_teams.iterrows()
                ],
            }
        )
    return leagues


def build_rosters(player_stats: pd.DataFrame, players: pd.DataFrame) -> pd.DataFrame:
    """Each league's active roster: (league, player_id, team_id).

    Derived from that league's player_stats rows (a player belongs to a
    league's roster if they have at least one row there) rather than from
    the players tab, whose single `team` column can only describe the
    newest league. Their team is the one on their most recent row in the
    league. Only `active` players count — same rule as before, applied to
    the global `status` column.
    """
    statuses = players.set_index("player_id")["status"]
    roster = (
        player_stats.sort_values("week")
        .groupby(["league", "player_id"], as_index=False)["team_id"]
        .last()
    )
    roster["status"] = roster["player_id"].map(statuses).fillna("active")
    return roster[roster["status"] == "active"][["league", "player_id", "team_id"]]


# ---------------------------------------------------------------------------
# Write
# ---------------------------------------------------------------------------


def _to_jsonable(value):
    """Convert a numpy/pandas scalar to a plain JSON-safe Python value.

    Dicts/lists/None (e.g. player_profiles' nested season_totals,
    weekly_stats, team_history) are already plain Python from their own
    builder functions, so they pass through as-is - pd.isna() chokes on
    array-likes (dicts/lists) and would otherwise need special-casing here.
    """
    if value is None or isinstance(value, (dict, list)):
        return value
    if pd.isna(value):
        return None
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.floating):
        return float(value)
    return value


def write_json(filename: str, records: list[dict]) -> None:
    """Write a list of records to src/data/<filename> as pretty JSON."""
    clean_records = [{key: _to_jsonable(value) for key, value in row.items()} for row in records]
    path = DATA_DIR / filename
    with path.open("w", encoding="utf-8") as f:
        json.dump(clean_records, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Wrote {len(clean_records)} records to {path.relative_to(DATA_DIR.parent.parent)}")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def _check_leagues(teams: pd.DataFrame, matches: pd.DataFrame, player_stats: pd.DataFrame) -> None:
    """Fail loudly on a missing/unknown `league` instead of silently dropping
    those rows (a blank league would vanish from every per-league groupby)."""
    known = set(teams["league"].dropna())
    for name, df in [("matches", matches), ("player_stats", player_stats)]:
        if df["league"].isna().any():
            raise ValueError(f"{name} tab has rows with a blank `league`")
        unknown = set(df["league"]) - known
        if unknown:
            raise ValueError(f"{name} tab uses league(s) {sorted(unknown)} that aren't on the teams tab")


def main() -> None:
    sheets = load_sheets()
    _check_leagues(sheets["teams"], sheets["matches"], sheets["player_stats"])
    sheets = resolve_ids(sheets)
    matches, player_stats, players, teams = (
        sheets["matches"],
        sheets["player_stats"],
        sheets["players"],
        sheets["teams"],
    )

    leagues = build_leagues(teams, matches)
    league_order = [league["id"] for league in leagues]
    rosters = build_rosters(player_stats, players)

    league_table = build_league_table(matches, player_stats, rosters)
    standings_history = build_standings_history(matches, player_stats, players)
    _check_history(standings_history, league_table)

    write_json("leagues.json", leagues)
    write_json("league_table.json", league_table)
    write_json("standings_history.json", standings_history)
    write_json("matches.json", build_matches(matches))
    write_json("week_summaries.json", build_week_summaries(matches))
    goal_rows = build_goal_events(sheets["goal_events"], player_stats, matches, players)
    write_json("goal_events.json", goal_rows)
    write_json("player_leaderboard.json", build_leaderboard(player_stats, players))
    write_json(
        "player_profiles.json",
        build_player_profiles(
            player_stats, players, league_order, matches, league_table, sheets["goal_events"], goal_rows
        ),
    )

    update_metadata(DATA_DIR)

    import league_source

    if league_source.source() == "d1":
        league_source.save_version(league_source.load_snapshot())


if __name__ == "__main__":
    main()
