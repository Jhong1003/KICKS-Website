"""Check the REAL kicks-league D1 against the Sheet.

Reads the public snapshot from the remote database (through wrangler, so you
need to be logged in to the club's Cloudflare account) and checks, like d1/roundtrip_check.py does for a local copy, that the
Sheet tabs rebuilt from it are identical to the Sheet right now and that
every generated site file comes out byte-for-byte the same.

    python3 d1/remote_check.py            # asks the remote D1 itself
    python3 d1/remote_check.py FILE.json  # or checks a saved `wrangler --json` export
"""
from __future__ import annotations

import filecmp
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import roundtrip_check as rc  # noqa: E402
import sheet_to_d1 as s2d  # noqa: E402


def load_snapshot(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    # wrangler --json gives [{"results": [{"snapshot": "<json text>"}], ...}]
    if isinstance(data, list):
        data = data[0]["results"][0]["snapshot"]
    return json.loads(data) if isinstance(data, str) else data


def fetch_remote() -> Path:
    """Run d1/public_snapshot.sql on the remote kicks-league D1. Comment lines
    are dropped first: wrangler reads a --command starting with "--" as a flag."""
    sql = "\n".join(line for line in s2d.SNAPSHOT_SQL.read_text().splitlines() if not line.lstrip().startswith("--"))
    out = Path(__file__).resolve().parent / "out" / "remote_snapshot.json"
    out.parent.mkdir(exist_ok=True)
    result = subprocess.run(["npx", "wrangler", "d1", "execute", "kicks-league", "--remote", "--json", "--command", sql],
                            capture_output=True, text=True)
    if result.returncode != 0:
        sys.exit("wrangler failed:\n" + result.stdout + result.stderr)
    out.write_text(result.stdout, encoding="utf-8")
    return out


def main() -> int:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else fetch_remote()
    snapshot = load_snapshot(path)
    print(f"Remote snapshot: published_version {snapshot['published_version']}, "
          + ", ".join(f"{k} {len(v)}" for k, v in snapshot.items() if isinstance(v, list)))
    raw = s2d.load_raw_sheets()
    remote = s2d.sheets_from_snapshot(snapshot)
    problems = []
    for tab in s2d.TAB_COLUMNS:
        want = raw[tab].dropna(how="all").reset_index(drop=True)
        try:
            pd.testing.assert_frame_equal(remote[tab], want, check_dtype=True)
            print(f"  tab {tab:13} same ({len(want)} rows)")
        except AssertionError as e:
            problems.append(f"tab {tab} differs between the remote D1 and the Sheet:\n{e}")
    with tempfile.TemporaryDirectory() as tmp:
        a, b = Path(tmp) / "sheet", Path(tmp) / "remote"
        rc.run_pipeline(raw, a)
        rc.run_pipeline(remote, b)
        for name in rc.OUTPUTS:
            if filecmp.cmp(a / name, b / name, shallow=False):
                print(f"  site file {name:24} same")
            else:
                problems.append(f"site file {name} differs between the remote D1 and the Sheet")
    if problems:
        print("\nFAILED:\n" + "\n".join(problems))
        return 1
    print("\nOK: the remote kicks-league D1 gives exactly the same site as the Sheet.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
