"""Checks a decrypted backup tar before anything is unpacked, then (optionally) unpacks it.

    python3 -I scripts/backup/check_tar.py BACKUP.tar BACKUP_ID DEST          # check only
    python3 -I scripts/backup/check_tar.py BACKUP.tar BACKUP_ID DEST --extract

Only plain files and folders under one top folder named BACKUP_ID pass. Anything else
stops it before a single file is written: symbolic or hard links, devices and other
special files, absolute paths, "..", a path listed twice, or a path that would land
outside DEST. With --extract, DEST must be an empty folder inside the encrypted work
space; the unpacked tree is checked again afterwards. Prints counts and PASS/FAIL only,
never file contents. Exit code 0 = PASS. Part of docs/league-d1-backup.md.
"""
import argparse
import os
import posixpath
import sys
import tarfile
from collections import Counter


def check(tar, top, dest):
    """(counts, problems) for every member of the tar; reads headers only."""
    bad, kinds, seen = Counter(), Counter(), set()
    root = os.path.realpath(dest)
    members = tar.getmembers()
    kinds["total"] = len(members)
    for m in members:
        name = m.name
        if m.isreg():
            kinds["file"] += 1
        elif m.isdir():
            kinds["dir"] += 1
        elif m.issym():
            bad["symlink"] += 1
        elif m.islnk():
            bad["hardlink"] += 1
        else:
            bad["special"] += 1
        if name.startswith("/") or "\\" in name or "\x00" in name:
            bad["absolute_or_odd"] += 1
        if ".." in name.split("/"):
            bad["dotdot"] += 1
        norm = posixpath.normpath(name)
        if norm.split("/")[0] != top:
            bad["unexpected_top"] += 1
        if norm in seen:
            bad["duplicate"] += 1
        seen.add(norm)
        target = os.path.realpath(os.path.join(root, norm))
        if not (target == root or target.startswith(root + os.sep)):
            bad["outside_dest"] += 1
    return kinds, bad


def unpacked(dest):
    """(files, dirs, odd) of what is now in dest; odd = links or non-regular files."""
    files = dirs = odd = 0
    for here, ds, fs in os.walk(dest):
        for d in ds:
            if os.path.islink(os.path.join(here, d)):
                odd += 1
            else:
                dirs += 1
        for f in fs:
            p = os.path.join(here, f)
            if os.path.islink(p) or not os.path.isfile(p):
                odd += 1
            else:
                files += 1
    return files, dirs, odd


def main(argv=None):
    ap = argparse.ArgumentParser(description="Check (and optionally unpack) a backup tar safely.")
    ap.add_argument("tar")
    ap.add_argument("backup_id", help="the one allowed top folder name")
    ap.add_argument("dest")
    ap.add_argument("--extract", action="store_true")
    a = ap.parse_args(argv)
    with tarfile.open(a.tar, "r:") as t:
        kinds, bad = check(t, a.backup_id, a.dest)
        print("members", kinds["total"], "files", kinds["file"], "dirs", kinds["dir"])
        print("bad", dict(bad) if bad else "none")
        ok = not bad and kinds["file"] > 0
        print("TAR_CHECK", "PASS" if ok else "FAIL")
        if not ok:
            return 1
        if a.extract:
            if os.listdir(a.dest):
                print("EXTRACT FAIL dest not empty")
                return 1
            t.extractall(os.path.realpath(a.dest), filter="data")
            files, dirs, odd = unpacked(a.dest)
            print("extracted files", files, "dirs", dirs, "odd", odd)
            ok = files == kinds["file"] and odd == 0
            print("EXTRACT", "PASS" if ok else "FAIL")
            if not ok:
                return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
