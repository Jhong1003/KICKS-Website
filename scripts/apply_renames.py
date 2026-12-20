"""Carry a corrected player name into the hand-edited files that spell players by name.

A name is fixed on /admin/ (선수 이름), in the database. The generated files follow by
themselves, but team captains, approved moves, awards and the like are typed by name
(FILES), and would silently stop matching. The old name is what the committed
player_profiles.json still says for that player_id, so this runs before the validation and
before update_data.py writes the new one; running it again changes nothing.

    python scripts/apply_renames.py
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import league_source

ROOT = Path(__file__).resolve().parent.parent
FILES = ("src/data/team-info.json", "src/data/transfers.json", "src/data/transfer-news.json",
         "src/data/awards.json", "src/data/board.json", "report/spotlight.json")


def renamed(profiles: list[dict], players: list[dict]) -> dict[str, str]:
    """{old name: new name} of the players whose name differs from the one on the site."""
    now = {p["player_id"]: p["name"] for p in players}
    return {p["name"]: now[p["player_id"]] for p in profiles if now.get(p["player_id"], p["name"]) != p["name"]}


# Where FILES name a player: the value of one of these keys, or an item of a list (winners,
# spotlight). Anything else that reads the same (a team, a key, a comment) is left alone.
PLAYER_KEYS = ("captain", "player", "name")


def replace_names(text: str, names: dict[str, str]) -> str:
    """Every player who has an old name gets the new one, in one pass (two players can swap
    names); the rest of the file stays exactly as typed."""
    if not names:
        return text
    quoted = {json.dumps(old, ensure_ascii=False): json.dumps(new, ensure_ascii=False) for old, new in names.items()}
    old = "|".join(re.escape(q) for q in quoted)
    keys = "|".join(PLAYER_KEYS)
    return re.sub(rf'("(?:{keys})"\s*:\s*|[\[,]\s*)({old})(?!\s*:)', lambda m: m[1] + quoted[m[2]], text)


def main() -> None:
    if league_source.source() != "d1":
        return
    profiles = json.loads((ROOT / "src/data/player_profiles.json").read_text(encoding="utf-8"))
    names = renamed(profiles, league_source.load_snapshot()["players"])
    print(f"Player names changed since the last update: {len(names)}")
    for file in FILES:
        path = ROOT / file
        before = path.read_text(encoding="utf-8")
        after = replace_names(before, names)
        if after != before:
            json.loads(after)  # never leave a broken file behind
            path.write_text(after, encoding="utf-8")
            print(f"  {file}: updated")


if __name__ == "__main__":
    main()
