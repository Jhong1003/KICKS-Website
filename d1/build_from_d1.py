"""Build the site's data from D1 instead of the Sheet (the switch-over step).

Reads the public snapshot (d1/public_snapshot.sql: approved weeks only, one
consistent moment) from the kicks-league D1, turns it back into the Sheet's
tabs and runs the same pipeline (update_data.py) on them.

Until the switch it runs in **shadow mode**: it builds into a temporary
folder and compares with the committed src/data, writing nothing. That is
how to see, week by week, that D1 would publish exactly what the Sheet
publishes. `--write` puts the files into src/data (the switch itself; not
used by anything yet).

    python3 d1/build_from_d1.py                   # remote D1 through wrangler (your login)
    python3 d1/build_from_d1.py --snapshot F.json # a saved `wrangler --json` export
    python3 d1/build_from_d1.py --api             # Cloudflare's REST API, for GitHub Actions:
                                                  #   CLOUDFLARE_API_TOKEN (D1 read) and
                                                  #   CLOUDFLARE_ACCOUNT_ID in the environment
    python3 d1/build_from_d1.py --write           # (later) write src/data from D1

Exit code 1 in shadow mode when any file would change.
"""
from __future__ import annotations

import argparse
import filecmp
import json
import os
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import remote_check as rch  # noqa: E402
import roundtrip_check as rc  # noqa: E402
import sheet_to_d1 as s2d  # noqa: E402

DATABASE_ID = "e957989e-ef3b-4842-b8ef-bf98fa026f12"  # kicks-league (wrangler.jsonc)


def snapshot_sql() -> str:
    return "\n".join(line for line in s2d.SNAPSHOT_SQL.read_text().splitlines() if not line.lstrip().startswith("--"))


def fetch_api() -> dict:
    """The snapshot through Cloudflare's D1 REST API (what a workflow would use)."""
    token, account = os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not token or not account:
        sys.exit("--api needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
    request = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{DATABASE_ID}/query",
        data=json.dumps({"sql": snapshot_sql()}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        body = json.load(response)
    if not body.get("success"):
        sys.exit(f"D1 API error: {body.get('errors')}")
    return json.loads(body["result"][0]["results"][0]["snapshot"])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--snapshot", type=Path, help="a saved wrangler --json export of the snapshot")
    source.add_argument("--api", action="store_true", help="read D1 through the REST API")
    parser.add_argument("--write", action="store_true", help="write src/data (the switch; not used yet)")
    args = parser.parse_args()

    if args.api:
        snapshot = fetch_api()
    else:
        snapshot = rch.load_snapshot(args.snapshot or rch.fetch_remote())
    print(f"D1 snapshot: published_version {snapshot['published_version']}, "
          + ", ".join(f"{k} {len(v)}" for k, v in snapshot.items() if isinstance(v, list)))

    tabs = s2d.sheets_from_snapshot(snapshot)
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "d1"
        rc.run_pipeline(tabs, out)
        changed = [name for name in rc.OUTPUTS[:-1] if not filecmp.cmp(out / name, s2d.DATA / name, shallow=False)]
        for name in rc.OUTPUTS[:-1]:
            print(f"  {name:24} {'would change' if name in changed else 'same'}")
        if args.write:
            for name in changed:
                shutil.copyfile(out / name, s2d.DATA / name)
            print(f"\nWrote {len(changed)} file(s) into src/data from D1 (published_version {snapshot['published_version']}).")
            return 0
    if changed:
        print(f"\nShadow run: D1 would change {len(changed)} file(s). Nothing was written.")
        return 1
    print("\nShadow run: D1 gives exactly the site the Sheet gives now. Nothing was written.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
