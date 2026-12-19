"""Put a `wrangler d1 export` file in an order D1 can load again.

    python3 -I scripts/backup/restore_order.py <export.sql> <ordered.sql>

An export writes each table with its rows in the order the tables were made. D1 refuses a
row whose table refers to one that doesn't exist yet (kicks-league: teams -> players), so
the file can't be loaded into a new database as it is (found in the 2026-12-19 drill).
This writes every table first, then the rows, the referred-to tables before the ones that
refer to them, then indexes, triggers and views. No statement is changed, added or left
out. The result is loaded into a throwaway SQLite database with foreign keys on before it
is written. Only counts are printed. Both files hold personal data: keep them in the
encrypted work space.
"""
import re
import sqlite3
import sys
from pathlib import Path

INSERT = re.compile(r'\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`\[]?(\w+)', re.I)
CREATE = re.compile(r"\s*CREATE\s+(TABLE|VIRTUAL\s+TABLE|UNIQUE\s+INDEX|INDEX|TRIGGER|VIEW)\b", re.I)


def statements(text: str) -> list[str]:
    out, current = [], ""
    for line in text.splitlines(keepends=True):
        current += line
        if current.strip() and sqlite3.complete_statement(current):
            out.append(current.rstrip("\n"))
            current = ""
    if current.strip():
        raise ValueError("the file ends in the middle of a statement")
    return out


def ordered(text: str) -> list[str]:
    first, tables, rows, sequence, last = [], [], {}, [], []
    for s in statements(text):
        insert, create = INSERT.match(s), CREATE.match(s)
        if "sqlite_sequence" in s.split("(", 1)[0]:
            sequence.append(s)
        elif insert:
            rows.setdefault(insert[1], []).append(s)
        elif create:
            (tables if create[1].upper().endswith("TABLE") else last).append(s)
        elif s.strip().upper().startswith("PRAGMA"):
            first.append(s)
        else:
            raise ValueError("a statement that isn't part of an export")
    db = sqlite3.connect(":memory:")
    for s in tables:
        db.execute(s)
    order: list[str] = []

    def visit(table: str, path: tuple = ()) -> None:
        if table in order or table in path:  # a table may refer to itself
            return
        for parent in sorted({r[2] for r in db.execute(f'PRAGMA foreign_key_list("{table}")')}):
            visit(parent, (*path, table))
        order.append(table)

    for table in rows:
        visit(table)
    return [*first, *tables, *(s for t in order for s in rows.get(t, [])), *sequence, *last]


def check(parts: list[str]) -> int:
    """Load it with foreign keys on; the number of rows."""
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("BEGIN")
    for s in parts:
        db.execute(s)
    db.execute("COMMIT")
    if db.execute("PRAGMA foreign_key_check").fetchall():
        raise ValueError("rows refer to rows that are missing")
    names = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
    return sum(db.execute(f'SELECT COUNT(*) FROM "{n}"').fetchone()[0] for n in names)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    source, target = Path(sys.argv[1]), Path(sys.argv[2])
    if target.exists():
        print("FAIL: the output file is already there")
        return 1
    try:
        text = source.read_text(encoding="utf-8")
        parts = ordered(text)
        if sorted(parts) != sorted(statements(text)):
            raise ValueError("a statement was lost")
        total = check(parts)
    except (ValueError, sqlite3.Error) as e:
        # An SQLite message can quote a row: say only which kind it was.
        print(f"FAIL: {e if isinstance(e, ValueError) else type(e).__name__}")
        return 1
    target.touch(mode=0o600)
    target.write_text("\n".join(parts) + "\n", encoding="utf-8")
    print(f"OK: {len(parts)} statements, {total} rows, loads with foreign keys on")
    return 0


if __name__ == "__main__":
    sys.exit(main())
