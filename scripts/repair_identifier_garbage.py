#!/usr/bin/env python3
"""Clear digit-less "identifier" readings that can never be a real number.

PROBLEM (measured on the live corpus, 2026-10-03)
-------------------------------------------------
The parser filled the two key identifier fields with whatever text sat near the
label, so 1,170 of 1,523 non-empty `Driver's Licence Details` /
`Passport / Travel Document` values are fragments of form labels and legal
boilerplate: `Name Australian Credit License Number` (a table header row read
as the value on pdf_b01e68641422.pdf), `licence no`, `to use this Agreement.`,
`VICtoRIa`, `CHN`, `Pasport/`. Every Australian driver's-licence format and the
Australian passport format contain at least one digit, so a digit-less value
cannot be an identifier of either kind. The identity page reported each of
these as `format_fail` ("review the source file"), sending the reviewer to look
for a number that was never on the page.

RULE (format-only, conservative)
--------------------------------
A value is garbage when, after the SAME canonicalisation the app applies
(strip country prefixes, take the first `;`/`/` segment, remove spaces,
hyphens, dots, upper-case), it contains NO digit. Values WITH digits are never
touched here: a digit-bearing value that fails the shape check is a borderline
OCR case that stays visible for human review (the `format_fail` tier is the
designed behavior for it).

SAFETY (same pattern as audit_critical_fields.py)
-------------------------------------------------
* Read-only dry run by default; ``--apply`` requires a fresh SQLite backup.
* Never touches a row a human has touched: rows with a non-null
  ``corrected_value`` or ``approved = 1`` are reported as protected, not changed.
* The original extraction is preserved: the correction is written through the
  app's own reviewer semantics — ``corrected_value = ''`` ("reviewer says there
  is no number here"), ``validated = 0``, ``validation_status = 'invalid'`` —
  so exports and the identity page treat the field as absent while the raw
  ``field_value`` remains on record.
* An audit table records every verdict with the reason and a timestamp.

Run:
    python repair_identifier_garbage.py --db data/app.db            # dry run
    python repair_identifier_garbage.py --db data/app.db \
        --apply --backup backups/repair-<ts>.db
"""
from __future__ import annotations

import argparse
import os
import re
import sqlite3
import sys
from collections import Counter
from datetime import datetime, timezone

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# The two key identifier fields, exactly as the extractor names them.
IDENTIFIER_FIELDS = (
    "Driver’s Licence Details",
    "Passport / Travel Document",
)

# Country / issuing prefixes the corpus stores glued to numbers
# (mirrors server/services/identifierKey.ts COUNTRY_PREFIXES).
COUNTRY_PREFIXES = ("AUS", "AUS.", "CHN", "CHN.", "NZL", "GBR", "CAN", "USA", "HKG", "SGP", "IND", "PHL", "VNM")


def canonicalise(value: str) -> str:
    """Mirror canonicaliseIdentifier() from server/services/identifierKey.ts."""
    v = (value or "").strip().upper()
    v = re.split(r"[;/]", v, maxsplit=1)[0].strip()
    for prefix in COUNTRY_PREFIXES:
        if v.startswith(prefix + " "):
            v = v[len(prefix) + 1:].strip()
            break
    return re.sub(r"[\s\-.]+", "", v)


def is_garbage(value: str) -> bool:
    """True when the canonical value cannot be any AU licence or passport number."""
    canonical = canonicalise(value)
    return bool(canonical) and not any(ch.isdigit() for ch in canonical)


def integrity(db: sqlite3.Connection) -> None:
    row = db.execute("PRAGMA integrity_check").fetchone()
    if not row or row[0] != "ok":
        raise RuntimeError(f"integrity_check failed: {row!r}")


def backup(source: str, destination: str) -> None:
    if os.path.exists(destination):
        raise RuntimeError(f"refusing to overwrite backup: {destination}")
    src = sqlite3.connect(source, timeout=60)
    dst = sqlite3.connect(destination)
    try:
        src.backup(dst, pages=1000, sleep=0.05)
        dst.commit()
    finally:
        dst.close()
        src.close()
    os.chmod(destination, 0o600)


def now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", required=True)
    parser.add_argument("--backup", help="required with --apply")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.apply and not args.backup:
        parser.error("--apply requires --backup")
    if args.backup and not args.apply:
        parser.error("--backup is only valid with --apply")
    db_path = os.path.abspath(args.db)
    if not os.path.isfile(db_path):
        raise SystemExit(f"database not found: {db_path}")
    if args.apply:
        backup(db_path, os.path.abspath(args.backup))

    db = sqlite3.connect(db_path, timeout=120)
    db.row_factory = sqlite3.Row
    stats: Counter = Counter()
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA busy_timeout=120000")
        integrity(db)
        db.execute(
            """
            CREATE TABLE IF NOT EXISTS identifier_garbage_audit (
              field_id TEXT PRIMARY KEY,
              field_name TEXT NOT NULL,
              filename TEXT NOT NULL,
              verdict TEXT NOT NULL,
              reason TEXT NOT NULL,
              checked_at TEXT NOT NULL
            )
            """
        )
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        # Same join as audit_critical_fields.py: only rows the app actually
        # reads (the latest extraction of each document).
        rows = db.execute(
            """
            SELECT f.id, f.field_name, f.field_value, f.corrected_value, f.approved, d.filename
            FROM fields f
            JOIN documents d ON d.latest_extraction_id = f.extraction_id
            WHERE f.field_name IN (?, ?)
            """,
            IDENTIFIER_FIELDS,
        ).fetchall()
        for row in rows:
            value = row["corrected_value"] if row["corrected_value"] is not None else row["field_value"]
            raw_value = (str(value) if value is not None else "").strip()
            protected = row["corrected_value"] is not None or row["approved"] == 1
            if not raw_value:
                stats["empty"] += 1
                verdict, reason = "empty", "empty"
            elif is_garbage(raw_value):
                if protected:
                    verdict, reason = "protected_garbage", "digit-less but corrected/approved"
                else:
                    verdict, reason = "cleared", "digit-less: cannot be any AU licence or passport number"
                    db.execute(
                        """
                        UPDATE fields
                        SET corrected_value = '', validated = 0, validation_status = 'invalid'
                        WHERE id = ?
                        """,
                        (row["id"],),
                    )
            elif protected:
                verdict, reason = "protected", "human-corrected or approved"
            else:
                verdict, reason = "kept", "has digits: shape review is the designed behavior"
            stats[verdict] += 1
            db.execute(
                """
                INSERT INTO identifier_garbage_audit(field_id, field_name, filename, verdict, reason, checked_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(field_id) DO UPDATE SET
                  field_name=excluded.field_name, filename=excluded.filename,
                  verdict=excluded.verdict, reason=excluded.reason,
                  checked_at=excluded.checked_at
                """,
                (row["id"], row["field_name"], row["filename"], verdict, reason, now()),
            )
        if args.apply:
            integrity(db)
            db.commit()
            stats["mode"] = "apply"
        else:
            db.rollback()
            stats["mode"] = "dry-run"
    finally:
        db.close()

    for key in sorted(stats):
        print(f"  {key}: {stats[key]}")
    scanned = stats["empty"] + stats["cleared"] + stats["protected_garbage"] + stats["protected"] + stats["kept"]
    print(f"identifier fields scanned: {scanned}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

