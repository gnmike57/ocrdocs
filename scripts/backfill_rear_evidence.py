#!/usr/bin/env python3
"""Backfill rear-card evidence (expiry / big MM-YY mark / number / name) on the
existing rear-licence sidecar rows.

The sidecar (`rear_licences/index.jsonl`) is a private review index: one row
per confirmed rear-card occurrence with the cropped card asset, the page asset
and the source document. Rows written before the evidence pass carry no
`extractedFields`. This script derives what it can from data that is ALREADY in
the database (the latest extraction of the document the rear sits on) and
writes it back on each row:

  * `expiryFull`   — a calendar-valid full expiry date from the page's
                     `Driver Licence Expiry Date` field;
  * `expiryMonth` / `expiryYear` — the big `MM-YY` month/year mark (the value
                     fits `MM-YY` / `MM-YYYY` / `MMM-YYYY`), e.g. `03-99`.

It never invents a value, never reads a filename, and prints aggregates only
(counts per field / per shape class — no values). Existing `extractedFields`
values on a row are preserved; only missing keys are filled.

Dry-run by default. `--apply` writes the index atomically after a backup copy.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import sqlite3
import sys
from collections import Counter
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

EXPIRY_FIELD = "Driver Licence Expiry Date"
LICENCE_FIELD = "Driver\u2019s Licence Details"

MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}


def _real(y: int, m: int, d: int) -> bool:
    if y < 1900 or y > 2100 or m < 1 or m > 12 or d < 1 or d > 31:
        return False
    try:
        _dt.date(y, m, d)
        return True
    except ValueError:
        return False


def _expand2(two: str) -> int:
    v = int(two)
    return 2000 + v if v < 30 else 1900 + v


def parse_full_date(raw: str | None) -> str:
    """YYYYMMDD or '' — mirrors server/services/rearLicenceEvidence.ts."""
    s = (raw or "").strip()
    if not s:
        return ""
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4})$", s)
    if m:
        d, mo, y = int(m[1]), int(m[2]), int(m[3])
        if _real(y, mo, d):
            return f"{y:04d}{mo:02d}{d:02d}"
        if d <= 12 and _real(y, d, mo):
            return f"{y:04d}{d:02d}{mo:02d}"
        return ""
    m = re.match(r"^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})$", s)
    if m:
        y, mo, d = int(m[1]), int(m[2]), int(m[3])
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2})$", s)
    if m:
        d, mo, y = int(m[1]), int(m[2]), _expand2(m[3])
        if _real(y, mo, d):
            return f"{y:04d}{mo:02d}{d:02d}"
        if d <= 12 and _real(y, d, mo):
            return f"{y:04d}{d:02d}{mo:02d}"
        return ""
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$", s)
    if m and m[2].lower() in MONTHS:
        y, mo, d = int(m[3]), MONTHS[m[2].lower()], int(m[1])
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{2})$", s)
    if m and m[2].lower() in MONTHS:
        y, mo, d = _expand2(m[3]), MONTHS[m[2].lower()], int(m[1])
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    m = re.match(r"^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$", s)
    if m and m[1].lower() in MONTHS:
        y, mo, d = int(m[3]), MONTHS[m[1].lower()], int(m[2])
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    m = re.match(r"^(\d{1,2})([A-Za-z]{3,9})\.?(\d{4})$", s)
    if m and m[2].lower() in MONTHS:
        y, mo, d = int(m[3]), MONTHS[m[2].lower()], int(m[1])
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    return ""


def parse_month_year(raw: str | None) -> tuple[int, int] | None:
    s = (raw or "").strip()
    if not s:
        return None
    m = re.match(r"^(\d{1,2})\s*[-/.\s]\s*(\d{2}|\d{4})$", s)
    if m:
        mo = int(m[1])
        y = _expand2(m[2]) if len(m[2]) == 2 else int(m[2])
        if 1 <= mo <= 12 and 1900 <= y <= 2100:
            return mo, y
        return None
    m = re.match(r"^([A-Za-z]{3,9})\.?\s*[-/.\s]?\s*(\d{4})$", s)
    if m and m[1].lower() in MONTHS:
        y = int(m[2])
        if 1900 <= y <= 2100:
            return MONTHS[m[1].lower()], y
    return None


def shape_class(raw: str) -> str:
    return re.sub(r"[A-Za-z]", "A", re.sub(r"\d", "9", raw.strip()))[:24]


def latest_fields(conn: sqlite3.Connection, document_id: str) -> dict[str, str]:
    row = conn.execute("SELECT latest_extraction_id FROM documents WHERE id=?", (document_id,)).fetchone()
    ex = row[0] if row else None
    if not ex:
        row = conn.execute(
            "SELECT id FROM extractions WHERE document_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (document_id,),
        ).fetchone()
        ex = row[0] if row else None
    if not ex:
        return {}
    out: dict[str, str] = {}
    for name, value, corrected in conn.execute(
        "SELECT field_name, field_value, corrected_value FROM fields WHERE extraction_id=? ORDER BY rowid", (ex,)
    ):
        v = corrected if corrected is not None else value
        v = (str(v).strip() if v is not None else "")
        if v and name not in out:
            out[str(name)] = v
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", default="/home/flak3dd/ocrdocs/data/app.db", help="OCRDocs SQLite database (read-only)")
    parser.add_argument("--sidecar", default=None, help="rear-licences sidecar dir (default: <db dir>/rear_licences)")
    parser.add_argument("--apply", action="store_true", help="write the updated index.jsonl (default: dry run)")
    args = parser.parse_args()
    db = Path(args.db)
    sidecar = Path(args.sidecar) if args.sidecar else db.resolve().parent / "rear_licences"
    index = sidecar / "index.jsonl"
    if not db.is_file() or not index.is_file():
        raise SystemExit("db and index.jsonl must exist")

    rows = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines() if line.strip()]
    conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
    conn.execute("PRAGMA query_only=ON")
    counts: Counter[str] = Counter()
    shapes: Counter[str] = Counter()
    field_cache: dict[str, dict[str, str]] = {}
    updated = 0
    for row in rows:
        counts["rows"] += 1
        existing = row.get("extractedFields") if isinstance(row.get("extractedFields"), dict) else {}
        doc_id = row.get("documentId")
        if not doc_id:
            counts["no_document"] += 1
            continue
        if doc_id not in field_cache:
            field_cache[doc_id] = latest_fields(conn, str(doc_id))
        fields = field_cache[doc_id]
        if not fields:
            counts["no_extraction"] += 1
        derived: dict[str, object] = {}
        expiry_raw = fields.get(EXPIRY_FIELD, "")
        if expiry_raw:
            shapes[shape_class(expiry_raw)] += 1
            full = parse_full_date(expiry_raw)
            if full:
                derived["expiryFull"] = full
                counts["expiry_full"] += 1
            else:
                my = parse_month_year(expiry_raw)
                if my:
                    derived["expiryMonth"], derived["expiryYear"] = my
                    counts["expiry_month_year"] += 1
                else:
                    counts["expiry_unparsed"] += 1
        else:
            counts["expiry_absent"] += 1
        if derived and any(k not in existing for k in derived):
            merged = {**existing, **{k: v for k, v in derived.items() if k not in existing and v is not None}}
            row["extractedFields"] = merged
            updated += 1
    conn.close()

    report = {
        "mode": "apply" if args.apply else "dry-run",
        "rows": len(rows),
        "rows_updated": updated,
        "counts": dict(sorted(counts.items())),
        # shape classes only (no values): how the expiry field was written
        "expiry_shape_classes": dict(shapes.most_common(12)),
    }
    if args.apply and updated:
        backup = index.with_suffix(".jsonl.bak")
        shutil.copy2(index, backup)
        tmp = index.with_suffix(".jsonl.tmp")
        tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8", newline="\n")
        os.replace(tmp, index)
        report["backup"] = str(backup)
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
