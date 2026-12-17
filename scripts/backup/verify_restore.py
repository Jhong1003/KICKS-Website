"""Restores an unpacked backup into throwaway local SQLite files and checks it.

    python3 -I scripts/backup/verify_restore.py BACKUP_DIR WORK_DIR

BACKUP_DIR is the folder check_tar.py unpacked (it holds manifest.json, db/, r2/ and
meta/); WORK_DIR is an empty folder in the same encrypted work space. Nothing here
talks to Cloudflare: it reads files and writes SQLite files into WORK_DIR only.

In order, each step stopping the run when it fails:
  1. every path in the manifest is relative, without "..", unique and inside BACKUP_DIR;
  2. the files on disk are exactly the manifest's files plus manifest.json; files under
     meta/ are allowed but counted as "unhashed" (the manifest has no hash for them);
     macOS "._" metadata files are counted and left out;
  3. every database export and receipt file has the manifest's size and SHA-256, and
     meta/r2_map.json (if there) says the same as the manifest;
  4. each export is loaded with `sqlite3 -bail`: the first error stops it, the partly
     loaded file is deleted, and only the error's kind is printed (the full message
     stays in WORK_DIR/<db>.err);
  5. integrity_check, foreign_key_check, and the tables the repo's migrations create
     (read from wrangler.jsonc's migrations_dir, plus kicks-members from NOT_YET_BOUND)
     are all there; for kicks-members also every trigger its migrations create;
  6. row counts against the manifest's `pre` counts: they must match where the manifest
     says "MATCH"; otherwise (visits, which keeps changing) they are printed and compared
     for reference only, since the manifest's numbers came from live queries, not from
     the export itself;
  7. receipts: the restored `receipts` table and the manifest's R2 list have the same
     keys and sizes, and every receipt_key used elsewhere exists.

Prints counts and PASS/FAIL only: no rows, names, emails or receipt keys. Exit code
0 = PASS. Restoring here proves the backup can be read back; it does not restore D1.
See docs/league-d1-backup.md.
"""
import hashlib
import json
import os
import posixpath
import re
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
ERROR_KINDS = ("syntax", "constraint", "malformed", "no such", "already exists", "misuse")
fails = []


def fail(msg):
    fails.append(msg)
    print("FAIL", msg)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def parse_jsonc(text):
    """JSONC → data: drops // and /* */ comments outside strings, then trailing commas."""
    out, in_str, i = [], False, 0
    while i < len(text):
        c, nxt = text[i], text[i + 1] if i + 1 < len(text) else ""
        if in_str:
            out.append(c)
            if c == "\\":
                out.append(nxt)
                i += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
            out.append(c)
        elif c == "/" and nxt == "/":
            while i < len(text) and text[i] != "\n":
                i += 1
            out.append("\n")
        elif c == "/" and nxt == "*":
            i = text.index("*/", i + 2) + 1
        else:
            out.append(c)
        i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))


# Databases whose migrations are in the repo but which are not in wrangler.jsonc yet (no
# live binding). Once one is bound there, wrangler.jsonc's entry is used instead.
NOT_YET_BOUND = {"kicks-members": "migrations-members"}
# Databases whose triggers must all be back after a restore: the members database's
# triggers keep deletions, the president rule and kept records from being undone.
TRIGGERS_REQUIRED = {"kicks-members"}


def _databases(repo):
    cfg = parse_jsonc((repo / "wrangler.jsonc").read_text())
    dbs = [{"database_name": d["database_name"], "migrations_dir": d["migrations_dir"]} for d in cfg.get("d1_databases", [])]
    bound = {d["database_name"] for d in dbs}
    return dbs + [{"database_name": n, "migrations_dir": m} for n, m in NOT_YET_BOUND.items() if n not in bound]


def expected_triggers(repo=REPO):
    """{database_name: set of trigger names its migrations create}, for TRIGGERS_REQUIRED only."""
    out = {}
    for d in _databases(repo):
        if d["database_name"] not in TRIGGERS_REQUIRED:
            continue
        names = set()
        for sql in sorted((repo / d["migrations_dir"]).glob("*.sql")):
            text = re.sub(r"--[^\n]*", "", sql.read_text())
            for create, drop in re.findall(
                    r'CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)|DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?"?(\w+)', text, re.I):
                if create:
                    names.add(create.lower())
                else:
                    names.discard(drop.lower())
        out[d["database_name"]] = names
    return out


def expected_tables(repo=REPO):
    """{database_name: set of table names its migrations create}, from wrangler.jsonc (and NOT_YET_BOUND)."""
    tables = {}
    for d in _databases(repo):
        names = set()
        for sql in sorted((repo / d["migrations_dir"]).glob("*.sql")):
            text = re.sub(r"--[^\n]*", "", sql.read_text())
            # In file order: CREATE adds a table, DROP removes it, ALTER ... RENAME TO renames it.
            for create, drop, old, new in re.findall(
                    r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)|DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)'
                    r'|ALTER\s+TABLE\s+"?(\w+)"?\s+RENAME\s+TO\s+"?(\w+)', text, re.I):
                if create:
                    names.add(create.lower())
                elif drop:
                    names.discard(drop.lower())
                else:
                    names.discard(old.lower())
                    names.add(new.lower())
        tables[d["database_name"]] = names | {"d1_migrations"}
    return tables


def error_kind(text):
    low = text.lower()
    return next((k for k in ERROR_KINDS if k in low), "other")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2:
        print(__doc__.splitlines()[2].strip())
        return 2
    base, work = os.path.realpath(argv[0]), argv[1]
    manifest = json.loads(Path(base, "manifest.json").read_text())
    dbs, r2 = manifest.get("db", {}), manifest.get("r2", [])

    # 1. manifest paths
    paths = [d["file"] for d in dbs.values()] + [o["file"] for o in r2]
    unsafe, seen = 0, set()
    for p in paths:
        norm = posixpath.normpath(p)
        target = os.path.realpath(os.path.join(base, norm))
        if p.startswith("/") or ".." in p.split("/") or norm in seen or not target.startswith(base + os.sep):
            unsafe += 1
        seen.add(norm)
    print("manifest paths", len(paths), "unsafe", unsafe)
    if unsafe:
        fail("manifest path")
        return 1

    # 2. the files on disk
    expect = seen | {"manifest.json"}
    actual, meta, apple = set(), 0, 0
    for here, _, files in os.walk(base):
        for f in files:
            rel = os.path.relpath(os.path.join(here, f), base).replace(os.sep, "/")
            if f.startswith("._"):
                apple += 1
            elif rel.startswith("meta/"):
                meta += 1
            else:
                actual.add(rel)
    missing, extra = expect - actual, actual - expect
    print("files expected", len(expect), "actual", len(actual), "missing", len(missing), "extra", len(extra),
          "unhashed_meta", meta, "mac_metadata(._)", apple)
    if missing or extra:
        fail("file set")

    # 3. sizes and hashes
    wrong, jpeg = 0, 0
    for d in dbs.values():
        p = os.path.join(base, d["file"])
        if os.path.exists(p) and (os.path.getsize(p) != d["bytes"] or sha256(p) != d["sha256"]):
            wrong += 1
    for o in r2:
        p = os.path.join(base, o["file"])
        if not os.path.exists(p) or not (o.get("ok") and os.path.getsize(p) == o["bytes"] == o.get("bytes_expected", o["bytes"])
                                         and sha256(p) == o["sha256"]):
            wrong += 1
            continue
        with open(p, "rb") as f:
            jpeg += f.read(3) == b"\xff\xd8\xff"
    print("hash/size checked", len(dbs) + len(r2), "mismatch", wrong, "jpeg_magic", jpeg)
    if wrong:
        fail("hash/size")
    r2_map = Path(base, "meta", "r2_map.json")
    if r2_map.exists() and json.loads(r2_map.read_text()) != r2:
        fail("meta/r2_map.json differs from the manifest")
    if fails:
        print("RESULT FAIL (stopped before loading)")
        return 1

    # 4. load each export, stopping at the first error
    if not shutil.which("sqlite3"):
        fail("sqlite3 command not found")
        return 1
    os.makedirs(work, exist_ok=True)
    restored = {}
    for name, d in dbs.items():
        db_path, err_path = os.path.join(work, name + ".db"), os.path.join(work, name + ".err")
        if os.path.exists(db_path):
            fail(f"{name}: {db_path} already exists")
            return 1
        with open(os.path.join(base, d["file"]), "rb") as fin, open(err_path, "wb") as ferr:
            rc = subprocess.run(["sqlite3", "-bail", db_path], stdin=fin, stdout=subprocess.DEVNULL, stderr=ferr).returncode
        if rc != 0:
            kind = error_kind(Path(err_path).read_text(errors="ignore"))
            if os.path.exists(db_path):
                os.remove(db_path)
            fail(f"{name} load rc={rc} type={kind}")
            print("RESULT FAIL (load stopped)")
            return 1
        print(name, "load OK")
        restored[name] = db_path

    # 5–6. structure and counts
    want_tables = expected_tables()
    want_triggers = expected_triggers()
    conns = {}
    for name, db_path in restored.items():
        c = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        conns[name] = c
        integrity = c.execute("PRAGMA integrity_check").fetchall()
        fk = c.execute("PRAGMA foreign_key_check").fetchall()
        have = {r[0].lower() for r in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        want = want_tables.get(name)
        missing_t = sorted(want - have) if want is not None else ["(no migrations known for this name)"]
        print(name, "integrity", "ok" if integrity == [("ok",)] else "BAD", "fk_violations", len(fk),
              "tables", len(have), "missing", missing_t, "extra", sorted(have - want) if want else [])
        if integrity != [("ok",)]:
            fail(name + " integrity")
        if fk:
            fail(name + " foreign keys")
        if missing_t:
            fail(name + " tables missing")
        if name in want_triggers and not want_triggers[name]:
            print(name, "triggers: no list from the migrations")
            fail(name + " trigger list missing")
        elif name in want_triggers:
            have_tr = {r[0].lower() for r in c.execute("SELECT name FROM sqlite_master WHERE type='trigger'")}
            missing_tr = sorted(want_triggers[name] - have_tr)
            print(name, "triggers", len(have_tr), "missing", missing_tr)
            if missing_tr:
                fail(name + " triggers missing")

        ref = (dbs[name].get("pre") or [{}])[0]
        got, unchecked = {}, []
        for key in ref:
            if key in have:
                got[key] = c.execute(f'SELECT COUNT(*) FROM "{key}"').fetchone()[0]
            elif key == "revisions" and "books" in have:
                got[key] = c.execute("SELECT group_concat(book_id||':'||revision, ',') FROM books").fetchone()[0]
            elif key == "max_change_id" and "change_log" in have:
                got[key] = c.execute("SELECT MAX(change_id) FROM change_log").fetchone()[0]
            elif key == "max_changes_id" and "changes" in have:
                got[key] = c.execute("SELECT MAX(change_id) FROM changes").fetchone()[0]
            elif key != "ok":
                unchecked.append(key)
        ref = {k: v for k, v in ref.items() if k in got}
        strict = dbs[name].get("consistency") == "MATCH"
        same = got == ref
        if strict:
            print(name, "counts vs manifest", "MATCH" if same else "MISMATCH", "| keys", len(got), "unchecked", len(unchecked))
            if not same:
                fail(name + " counts")
        else:
            print(name, "restored counts", {k: v for k, v in got.items()})
            print(name, "vs live reference", "same" if same else "differs", "(reference only; no snapshot baseline)")

    # 7. receipts
    if r2:
        holder = next((n for n, c in conns.items()
                       if c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").fetchone()), None)
        if holder is None:
            fail("no restored database has a receipts table")
        else:
            c = conns[holder]
            in_db = dict(c.execute("SELECT receipt_key, bytes FROM receipts").fetchall())
            in_manifest = {o["key"]: o["bytes"] for o in r2}
            used = set()
            for (table,) in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('receipts') AND name NOT LIKE 'sqlite_%'").fetchall():
                if any(col[1] == "receipt_key" for col in c.execute(f'PRAGMA table_info("{table}")')):
                    used |= {r[0] for r in c.execute(f'SELECT receipt_key FROM "{table}" WHERE receipt_key IS NOT NULL')}
            print("receipts db", len(in_db), "manifest", len(in_manifest),
                  "keys", "same" if set(in_db) == set(in_manifest) else "DIFF",
                  "bytes", "same" if in_db == in_manifest else "DIFF",
                  "referenced", len(used & set(in_db)), "dangling", len(used - set(in_db)))
            if in_db != in_manifest or used - set(in_db):
                fail("receipts")

    print("RESULT", "PASS" if not fails else "FAIL " + "; ".join(fails))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
