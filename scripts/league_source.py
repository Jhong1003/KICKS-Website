"""Where the league records come from: the kicks-league database (D1) or the Google Sheet.

LEAGUE_SOURCE picks it ("d1" or "sheet"). From D1 the records are the approved weeks
and the ended matches of open weeks that the server lets through (marked provisional),
read from https://kicksuiuc.com/api/league/public (no key needed), or from the
file LEAGUE_SNAPSHOT names: the data workflow saves one copy first, so that the
validation and the build read exactly the same records.

    python scripts/league_source.py snapshot.json   # save a copy
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_URL = "https://kicksuiuc.com/api/league/public"
DEFAULT_SOURCE = "d1"  # since 2026-12-19; the Sheet is the old record
TABLES = ("teams", "players", "matches", "attendance", "goal_events")


def source() -> str:
    name = os.environ.get("LEAGUE_SOURCE") or DEFAULT_SOURCE
    if name not in ("d1", "sheet"):
        raise SystemExit(f'LEAGUE_SOURCE must be "d1" or "sheet", not "{name}"')
    return name


def check_shape(snapshot: object) -> dict:
    """A half or empty answer must stop the run, never look like "no matches"."""
    if not isinstance(snapshot, dict) or not all(isinstance(snapshot.get(t), list) for t in TABLES):
        raise SystemExit("리그 기록을 읽지 못했습니다: 데이터베이스의 답이 예상한 모양이 아닙니다.")
    if not all(snapshot[t] for t in ("teams", "players", "matches")):
        raise SystemExit("리그 기록이 비어 있습니다: 팀, 선수 또는 경기가 하나도 없습니다.")
    return snapshot


def fetch_snapshot(url: str = PUBLIC_URL, tries: int = 3) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "kicks-data-update", "Accept": "application/json"})
    for left in range(tries - 1, -1, -1):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return check_shape(json.load(response))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
            if not left:
                raise SystemExit(f"리그 기록을 읽지 못했습니다 ({url}): {error}") from None
            time.sleep(5)
    raise AssertionError


def load_snapshot() -> dict:
    path = os.environ.get("LEAGUE_SNAPSHOT")
    return check_shape(json.loads(Path(path).read_text(encoding="utf-8"))) if path else fetch_snapshot()


def load_d1_sheets() -> dict[str, pd.DataFrame]:
    """The records as the Sheet's tabs, which is what the whole pipeline works on."""
    sys.path.insert(0, str(ROOT / "d1"))
    from sheet_to_d1 import sheets_from_snapshot

    return sheets_from_snapshot(load_snapshot())


def lost_results(matches: pd.DataFrame, published: list[dict]) -> list[str]:
    """Matches the site already shows a score for that have none any more. A result can be
    corrected, or the match marked cancelled afterwards (both on /admin/), but one that is
    simply gone means the wrong source or a database put back too far."""
    kept = matches["home_score"].notna() & matches["away_score"].notna()
    if "cancelled" in matches.columns:
        kept |= matches["cancelled"].eq(1)
    scored = set(matches.loc[kept, "match_id"])
    # A provisional result (an open week's ended match) may still go: the match reset or a
    # problem found in it before 확정. A confirmed one may not.
    return sorted(m["match_id"] for m in published
                  if m["status"] == "completed" and not m.get("provisional") and m["match_id"] not in scored)


VERSION_PATH = ROOT / "src" / "data" / "league-version.json"


def older_than_published(snapshot: dict) -> str | None:
    """Every approval (and every correction) raises published_version, so a lower one than
    the site was last built from means old records: a database put back, or an old answer."""
    last = json.loads(VERSION_PATH.read_text())["published_version"] if VERSION_PATH.exists() else 0
    now = snapshot.get("published_version")
    if not isinstance(now, int) or now < last:
        return f"기록이 사이트보다 오래된 버전입니다 (사이트 {last}, 지금 {now}) — 데이터베이스를 예전으로 되돌렸는지 확인해주세요"
    return None


def save_version(snapshot: dict) -> None:
    VERSION_PATH.write_text(json.dumps({"published_version": snapshot["published_version"]}) + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    got = fetch_snapshot()
    Path(sys.argv[1]).write_text(json.dumps(got, ensure_ascii=False), encoding="utf-8")
    print(f"Saved: published_version {got['published_version']}, " + ", ".join(f"{t} {len(got[t])}" for t in TABLES))
