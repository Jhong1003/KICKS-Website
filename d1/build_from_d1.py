"""Build the site's data from D1 and compare it with the committed src/data.

Reads the public snapshot (approved weeks only, one consistent moment), turns
it back into the Sheet's tabs and runs the same pipeline (update_data.py) on
them, in a temporary folder. Writes nothing into src/data: the data workflow
does that with scripts/update_data.py.

    python3 d1/build_from_d1.py                   # remote D1 through wrangler (your login)
    python3 d1/build_from_d1.py --site            # what the site serves (/api/league/public)
    python3 d1/build_from_d1.py --snapshot F.json # a saved copy of either
    python3 d1/build_from_d1.py --csv FOLDER      # also save the records as the Sheet's five
                                                  # tabs (CSV), to bring the Sheet up to date
                                                  # before going back to it

Exit code 1 when any file would change.
"""
from __future__ import annotations

import argparse
import filecmp
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import remote_check as rch  # noqa: E402
import roundtrip_check as rc  # noqa: E402
import sheet_to_d1 as s2d  # noqa: E402
import league_source  # noqa: E402  (sheet_to_d1 put scripts/ on the path)

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--snapshot", type=Path, help="a saved wrangler --json export of the snapshot")
    source.add_argument("--site", action="store_true", help="read what the site serves")
    parser.add_argument("--csv", type=Path, help="also save the records as the Sheet's tabs in this folder")
    args = parser.parse_args()

    if args.site:
        snapshot = league_source.fetch_snapshot()
    else:
        snapshot = rch.load_snapshot(args.snapshot or rch.fetch_remote())
    print(f"D1 snapshot: published_version {snapshot['published_version']}, "
          + ", ".join(f"{k} {len(v)}" for k, v in snapshot.items() if isinstance(v, list)))

    tabs = s2d.sheets_from_snapshot(snapshot)
    if args.csv:
        args.csv.mkdir(parents=True, exist_ok=True)
        for name, tab in tabs.items():
            tab.to_csv(args.csv / f"{name}.csv", index=False)
        print(f"Saved the Sheet's tabs as CSV in {args.csv}")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "d1"
        rc.run_pipeline(tabs, out)
        changed = [name for name in rc.OUTPUTS[:-1] if not filecmp.cmp(out / name, s2d.DATA / name, shallow=False)]
        for name in rc.OUTPUTS[:-1]:
            print(f"  {name:24} {'would change' if name in changed else 'same'}")
    if changed:
        print(f"\nShadow run: D1 would change {len(changed)} file(s). Nothing was written.")
        return 1
    print("\nShadow run: D1 gives exactly the site's data as it is now. Nothing was written.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
