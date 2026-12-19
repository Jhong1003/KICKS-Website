"""Run: python3 -m unittest tests.test_backup_scripts  (or discover -s tests). No network.

scripts/backup/check_tar.py and verify_restore.py on a made-up backup built from the
repo's own migrations: one that passes, and the ways a backup must be refused.
Needs the sqlite3 command (macOS has it); skipped without it."""
import hashlib
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CHECK_TAR = ROOT / "scripts" / "backup" / "check_tar.py"
VERIFY = ROOT / "scripts" / "backup" / "verify_restore.py"
BID = "20990101-0000"
DATABASES = {"kicks-league": "migrations-league", "kicks-finance": "migrations-finance", "kicks-visits": "migrations",
             "kicks-members": "migrations-members"}
JPEG = b"\xff\xd8\xff" + b"made-up receipt bytes"


def run(script, *args):
    r = subprocess.run([sys.executable, "-I", str(script), *map(str, args)], capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def sha(data):
    return hashlib.sha256(data).hexdigest()


def export_sql(db_name, extra_sql=""):
    """A made-up export: the repo's migrations, a d1_migrations table, a few test rows."""
    c = sqlite3.connect(":memory:")
    c.execute("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)")
    for f in sorted((ROOT / DATABASES[db_name]).glob("*.sql")):
        c.executescript(f.read_text())
        c.execute("INSERT INTO d1_migrations (name) VALUES (?)", (f.name,))
    if extra_sql:
        c.executescript(extra_sql)
    c.commit()
    return "\n".join(c.iterdump()) + "\n"


def counts(sql, keys):
    c = sqlite3.connect(":memory:")
    c.executescript(sql)
    out = {}
    for k in keys:
        if k == "revisions":
            out[k] = c.execute("SELECT group_concat(book_id||':'||revision, ',') FROM books").fetchone()[0]
        else:
            out[k] = c.execute(f'SELECT COUNT(*) FROM "{k}"').fetchone()[0]
    return out


class Backup:
    """A made-up unpacked backup folder (BID/...) in a temp dir, and its tar."""

    def __init__(self, tmp):
        self.tmp = Path(tmp)
        self.dir = self.tmp / "src" / BID
        for sub in ("db", "r2", "meta"):
            (self.dir / sub).mkdir(parents=True)
        finance_rows = """
            INSERT INTO books (book_id, default_dues_cents, revision, created_at, created_by) VALUES ('ZZ99', 1000, 3, '2099-01-01', 'test');
            INSERT INTO receipts VALUES ('receipts/test/0001.jpg', 'test', 'image/jpeg', %d, '2099-01-01');
        """ % len(JPEG)
        self.sql = {
            "kicks-league": export_sql("kicks-league", "INSERT INTO seasons VALUES ('ZZ99', 'Test', 99);"),
            "kicks-finance": export_sql("kicks-finance", finance_rows),
            "kicks-visits": export_sql("kicks-visits", "INSERT INTO daily_visits (date, visits) VALUES ('2099-01-01', 5);"),
        }
        self.manifest = {"backup_id": BID, "db": {}, "r2": []}
        for name, sql in self.sql.items():
            data = sql.encode()
            (self.dir / "db" / f"{name}.sql").write_bytes(data)
            keys = {"kicks-league": ["seasons", "teams"], "kicks-finance": ["books", "receipts", "revisions"], "kicks-visits": ["daily_visits"]}[name]
            pre = [counts(sql, keys)]
            self.manifest["db"][name] = {"file": f"db/{name}.sql", "bytes": len(data), "sha256": sha(data), "pre": pre, "post": pre,
                                         "consistency": "not required (live visits)" if name == "kicks-visits" else "MATCH"}
        (self.dir / "r2" / "0001.bin").write_bytes(JPEG)
        self.manifest["r2"].append({"n": 1, "key": "receipts/test/0001.jpg", "file": "r2/0001.bin", "bytes_expected": len(JPEG),
                                    "bytes": len(JPEG), "sha256": sha(JPEG), "type": "image/jpeg", "ok": True})
        (self.dir / "meta" / "r2_map.json").write_text(json.dumps(self.manifest["r2"]))
        (self.dir / "meta" / "pre_finance.json").write_text("[]")
        self.save()

    def save(self):
        (self.dir / "manifest.json").write_text(json.dumps(self.manifest))

    def tar(self, name="backup.tar"):
        path = self.tmp / name
        with tarfile.open(path, "w") as t:
            t.add(self.dir, arcname=BID)
        return path

    def verify(self):
        work = self.tmp / f"work{len(os.listdir(self.tmp))}"
        return run(VERIFY, self.dir, work), work


def tar_with(tmp, entries):
    """A tar built member by member: (name, type, data)."""
    path = Path(tmp) / "odd.tar"
    with tarfile.open(path, "w") as t:
        for name, kind, data in entries:
            info = tarfile.TarInfo(name)
            info.type = kind
            if kind == tarfile.SYMTYPE or kind == tarfile.LNKTYPE:
                info.linkname = data
                t.addfile(info)
            elif kind == tarfile.REGTYPE:
                info.size = len(data)
                t.addfile(info, io.BytesIO(data))
            else:
                t.addfile(info)
    return path


class CheckTarTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.dest = Path(self.tmp) / "dest"
        self.dest.mkdir()

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def refused(self, entries, reason):
        rc, out = run(CHECK_TAR, tar_with(self.tmp, entries), BID, self.dest, "--extract")
        self.assertEqual(rc, 1, out)
        self.assertIn(reason, out)
        self.assertIn("TAR_CHECK FAIL", out)
        self.assertEqual(os.listdir(self.dest), [], "nothing unpacked")

    def test_a_good_backup_unpacks(self):
        rc, out = run(CHECK_TAR, Backup(self.tmp).tar(), BID, self.dest, "--extract")
        self.assertEqual(rc, 0, out)
        self.assertIn("EXTRACT PASS", out)

    def test_refused_before_unpacking(self):
        ok = (f"{BID}/a.sql", tarfile.REGTYPE, b"x")
        self.refused([ok, (f"{BID}/link", tarfile.SYMTYPE, "/etc/passwd")], "symlink")
        self.refused([ok, (f"{BID}/hard", tarfile.LNKTYPE, f"{BID}/a.sql")], "hardlink")
        self.refused([ok, (f"{BID}/fifo", tarfile.FIFOTYPE, None)], "special")
        self.refused([ok, (f"{BID}/../../evil", tarfile.REGTYPE, b"x")], "dotdot")
        self.refused([ok, ("/abs", tarfile.REGTYPE, b"x")], "absolute_or_odd")
        self.refused([ok, ok], "duplicate")
        self.refused([("other/a.sql", tarfile.REGTYPE, b"x")], "unexpected_top")

    def test_dest_must_be_empty(self):
        (self.dest / "leftover").write_text("x")
        rc, out = run(CHECK_TAR, Backup(self.tmp).tar(), BID, self.dest, "--extract")
        self.assertEqual(rc, 1)
        self.assertIn("dest not empty", out)


@unittest.skipUnless(shutil.which("sqlite3"), "needs the sqlite3 command")
class VerifyRestoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.b = Backup(self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def test_a_good_backup_passes(self):
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 0, out)
        self.assertIn("RESULT PASS", out)
        self.assertIn("unhashed_meta 2", out)
        self.assertIn("kicks-visits vs live reference same", out)
        self.assertNotIn("receipts/test/0001.jpg", out, "receipt keys are never printed")

    def test_mac_metadata_is_left_out(self):
        (self.b.dir / "db" / "._kicks-league.sql").write_bytes(b"x")
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 0, out)
        self.assertIn("mac_metadata(._) 1", out)

    def test_an_extra_or_missing_file_stops_it(self):
        (self.b.dir / "r2" / "0002.bin").write_bytes(JPEG)
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("FAIL file set", out)
        self.assertIn("stopped before loading", out)

    def test_a_changed_file_stops_it(self):
        (self.b.dir / "r2" / "0001.bin").write_bytes(JPEG + b"!")
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("FAIL hash/size", out)

    def test_an_unsafe_manifest_path_stops_it(self):
        self.b.manifest["r2"][0]["file"] = "../outside.bin"
        self.b.save()
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("FAIL manifest path", out)

    def test_a_load_error_stops_it_and_leaves_no_half_database(self):
        sql = (self.b.sql["kicks-league"] + "INSERT INTO no_such_table VALUES (1);\n").encode()
        (self.b.dir / "db" / "kicks-league.sql").write_bytes(sql)
        self.b.manifest["db"]["kicks-league"].update(bytes=len(sql), sha256=sha(sql))
        self.b.save()
        (rc, out), work = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("load rc=1 type=no such", out)
        self.assertFalse((work / "kicks-league.db").exists())
        self.assertNotIn("kicks-finance load OK", out, "stops at the first database that fails")

    def test_a_count_that_does_not_match_fails(self):
        self.b.manifest["db"]["kicks-finance"]["pre"][0]["books"] = 2
        self.b.save()
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("kicks-finance counts vs manifest MISMATCH", out)

    def test_visits_counts_are_reference_only(self):
        self.b.manifest["db"]["kicks-visits"]["pre"][0]["daily_visits"] = 99
        self.b.save()
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 0, out)
        self.assertIn("kicks-visits vs live reference differs", out)

    def test_receipts_must_match_the_manifest(self):
        self.b.manifest["r2"][0]["key"] = "receipts/test/other.jpg"
        self.b.save()
        (self.b.dir / "meta" / "r2_map.json").write_text(json.dumps(self.b.manifest["r2"]))
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1)
        self.assertIn("keys DIFF", out)


if __name__ == "__main__":
    unittest.main()


class MembersRestoreTest(unittest.TestCase):
    """kicks-members is not bound in wrangler.jsonc yet; its tables and triggers are still checked."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.b = Backup(self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def add_members(self, extra_sql=""):
        sql = export_sql("kicks-members", extra_sql)
        data = sql.encode()
        (self.b.dir / "db" / "kicks-members.sql").write_bytes(data)
        pre = [counts(sql, ["deletion_ledger", "application_deletions", "record_deletions"])]
        self.b.manifest["db"]["kicks-members"] = {"file": "db/kicks-members.sql", "bytes": len(data), "sha256": sha(data),
                                                  "pre": pre, "post": pre, "consistency": "MATCH"}
        self.b.save()

    def test_a_members_export_with_every_table_and_trigger_passes(self):
        self.add_members()
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 0, out)
        self.assertIn("kicks-members triggers", out)
        self.assertIn("kicks-members counts vs manifest", out)

    def test_a_members_export_missing_a_trigger_fails(self):
        self.add_members("DROP TRIGGER record_deletions_kept;")
        (rc, out), _ = self.b.verify()
        self.assertEqual(rc, 1, out)
        self.assertIn("kicks-members triggers missing", out)
        self.assertIn("record_deletions_kept", out)

    def test_no_trigger_list_is_a_failure_not_a_pass(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("verify_restore", VERIFY)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        empty = Path(self.tmp) / "repo"
        empty.mkdir()
        (empty / "wrangler.jsonc").write_text("{}")
        self.assertEqual(mod.expected_triggers(empty), {"kicks-members": set()})
        self.assertEqual(len(mod.expected_triggers()["kicks-members"]), 29)

