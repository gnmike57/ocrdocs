#!/usr/bin/env python3
"""Backfill the driver-licence CARD number into the latest extraction's fields table.

Read-only dry-run by default. `--apply` inserts ONLY a new `Driver Licence Card
Number` row on the document's latest extraction when no row with that field name
exists for that extraction at all (any value). Existing rows -- including a
human `corrected_value` -- are never updated or deleted, and a re-run is
idempotent.

Candidate selection for each rear-licence sidecar row (`index.jsonl`):
  1. the row's `extractedFields.cardNumber` when present and format-valid;
  2. a card-number LABEL explicitly present inside the cell (`licence card
     number: X` / `card no: X`);
  3. otherwise a SECOND value in a multi-value `Driver’s Licence Details` cell
     (separator-split, >= 2 parts) after excluding the licence number(s) known
     from the sidecar `extractedFields.licenceNumber` or labelled in the cell.
     A bare single-part cell is NEVER treated as a card number: on the live
     corpus 49 such cells are the licence number itself (33 digits-only, 16
     alphanumeric), so reading one as a card number would mislabel it.

A new row is written with field_name `Driver Licence Card Number`, field_value =
candidate, confidence 0.9, validated 0, validation_status 'unverified',
approved 0.

Prints aggregate counts only -- never values, names, document ids or filenames.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sqlite3
import sys
import uuid
from collections import Counter
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

CARD_FIELD = "Driver Licence Card Number"
LICENCE_FIELD = "Driver\u2019s Licence Details"
LICENCE_FIELD_ALIASES = (LICENCE_FIELD, "Driver's Licence Details")
CARD_CONFIDENCE = 0.9

# Alphanumeric 6-16 with at least one digit, never a date.
CARD_FORMAT_RE = re.compile(r"^[A-Za-z0-9]{6,16}$")
SEP_SPLIT_RE = re.compile(r"[;,/|\r\n]+")
TOKEN_SPLIT_RE = re.compile(r"[\s;,/|]+")
STATE_CODE_RE = re.compile(r"\b(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\b")
MONTH_WORDS = (
    r"JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?"
    r"|AUG(?:UST)?|SEP(?:T(?:EMBER)?)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?"
)
DATE_SEP_RE = (
    re.compile(r"^\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{2,4}$"),
    re.compile(r"^\d{4}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{1,2}$"),
    re.compile(r"^\d{1,2}\s*[./-]\s*\d{2,4}$"),
    re.compile(
        rf"^(?:\d{{1,2}}(?:st|nd|rd|th)?\s*(?:{MONTH_WORDS})|(?:{MONTH_WORDS})\s*\d{{1,2}})\s*\d{{2,4}}$",
        re.I,
    ),
    re.compile(rf"^(?:{MONTH_WORDS})\d{{2}}\d{{4}}$", re.I),
)

# Labelled values inside a `Driver’s Licence Details` cell (when the page OCR
# kept the labels); plain cells have no labels and are split on separators.
CARD_LABEL_RE = re.compile(
    r"(?:licen[cs]e[\s_-]*card(?:[\s_-]*(?:number|no\.?|num|#))?"
    r"|card[\s_-]*(?:number|no\.?|num)"
    r"|card[\s_-]*no\.?[\s_-]*(?:\(?\s*(?:back|rear)\s*\)?)?"
    r"|dl[\s_-]*card(?:[\s_-]*(?:number|no\.?|num))?)"
    r"[\s:#-]*([A-Za-z0-9]{6,16})\b",
    re.I,
)
LICENCE_LABEL_RE = re.compile(
    r"(?:licen[cs]e[\s_-]*(?:number|no\.?|num|#)|dl[\s_-]*(?:number|no\.?|num|#)?)"
    r"[\s:#-]*([A-Za-z0-9]{6,16})\b",
    re.I,
)


def _real_date(year: int, month: int, day: int) -> bool:
    if year < 1900 or year > 2100 or month < 1 or month > 12 or day < 1 or day > 31:
        return False
    try:
        _dt.date(year, month, day)
        return True
    except ValueError:
        return False


def _looks_like_date(value: str) -> bool:
    s = value.strip()
    if not s:
        return False
    if any(rx.match(s) for rx in DATE_SEP_RE):
        return True
    u = s.upper()
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})", u)
    if m and _real_date(int(m[1]), int(m[2]), int(m[3])):
        return True
    m = re.fullmatch(r"(\d{2})(\d{2})(\d{4})", u)
    if m and _real_date(int(m[3]), int(m[2]), int(m[1])):
        return True
    m = re.fullmatch(r"(\d{2})(\d{2})(\d{2})", u)
    if m:
        yy = int(m[3])
        year = 2000 + yy if yy < 30 else 1900 + yy
        if _real_date(year, int(m[2]), int(m[1])):
            return True
    return False


def is_format_valid(value: object) -> bool:
    s = str(value).strip() if value is not None else ""
    if not CARD_FORMAT_RE.fullmatch(s):
        return False
    if not any(ch.isdigit() for ch in s):
        return False
    return not _looks_like_date(s)


def _alnum_upper(value: object) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def licence_key(value: object) -> str:
    """Compare licence numbers like the server's licenceKey: drop state codes,
    non-alphanumerics and leading zeros."""
    u = STATE_CODE_RE.sub("", str(value or "").upper())
    key = re.sub(r"[^A-Z0-9]", "", u)
    if not key:
        return ""
    return key.lstrip("0") or "0"


def _evidence_licence_keys(evidence: dict) -> set[str]:
    keys: set[str] = set()
    raw = evidence.get("licenceNumber") if isinstance(evidence, dict) else None
    if raw is None:
        return keys
    text = str(raw).strip()
    if not text:
        return keys
    tokens = TOKEN_SPLIT_RE.split(text)
    if text not in tokens:
        tokens.append(text)
    for tok in tokens:
        key = licence_key(tok)
        if key and len(key) >= 4 and any(ch.isdigit() for ch in key):
            keys.add(key)
    return keys


def choose_candidate(evidence: dict, fields: dict[str, str]):
    """Return (candidate, source, skip_reason, stats).

    `stats` is a small dict of per-row candidate flags so the caller can
    aggregate format-valid / format-invalid counts without printing values.
    """
    stats = {"evidence_card_present": 0, "format_valid": 0, "format_invalid": 0}

    ev_card = evidence.get("cardNumber") if isinstance(evidence, dict) else None
    if ev_card is not None and str(ev_card).strip():
        stats["evidence_card_present"] = 1
        card_text = str(ev_card).strip()
        if is_format_valid(card_text):
            stats["format_valid"] = 1
            return card_text, "evidence", None, stats
        stats["format_invalid"] = 1

    cell = ""
    for name in LICENCE_FIELD_ALIASES:
        value = fields.get(name)
        if value and str(value).strip():
            cell = str(value).strip()
            break
    if not cell:
        return None, None, "no_candidate", stats

    licence_keys = _evidence_licence_keys(evidence)
    labelled_card_tokens: list[str] = []
    for match in CARD_LABEL_RE.finditer(cell):
        labelled_card_tokens.append(match.group(1))
    for match in LICENCE_LABEL_RE.finditer(cell):
        key = licence_key(match.group(1))
        if key and any(ch.isdigit() for ch in key):
            licence_keys.add(key)

    def not_a_licence(token: str) -> bool:
        key = licence_key(token)
        return not (key and key in licence_keys)

    valid_labelled_cards: list[str] = []
    for tok in labelled_card_tokens:
        if is_format_valid(tok):
            if not_a_licence(tok):
                valid_labelled_cards.append(tok)
        else:
            stats["format_invalid"] += 1

    if valid_labelled_cards:
        unique_labelled = _dedupe(valid_labelled_cards)
        if len(unique_labelled) == 1:
            stats["format_valid"] += 1
            return unique_labelled[0], "licence_details", None, stats
        return None, None, "ambiguous_candidate", stats

    parts = [p.strip() for p in SEP_SPLIT_RE.split(cell) if p.strip()]
    # A single, unlabelled value in this cell is the licence number itself
    # (measured: 49 of 49 single-part cells are valid licence numbers). Only a
    # multi-value cell can carry a second, card-shaped value.
    if len(parts) < 2 and not licence_keys:
        return None, None, "single_value_cell", stats

    candidates: list[str] = []
    for part in parts:
        if is_format_valid(part):
            if not_a_licence(part):
                candidates.append(part)
        elif licence_keys:
            # A mixed whitespace part ("VIC 123456789 D0736379") is only
            # tokenised when a licence number is known to exclude; otherwise
            # whitespace-split tokens (e.g. "VIC 123456789") could be the
            # licence number itself.
            for tok in part.split():
                if is_format_valid(tok) and not_a_licence(tok):
                    candidates.append(tok)

    unique = _dedupe(candidates)
    if len(unique) == 1:
        stats["format_valid"] += 1
        return unique[0], "licence_details", None, stats
    if len(unique) > 1 and not licence_keys:
        # No known licence number to exclude with: keep only an unambiguous
        # shape split — one digits-only part (the licence) and one
        # letters+digits part (the card).
        digits_only = [v for v in unique if v.isdigit()]
        alnum = [v for v in unique if any(ch.isalpha() for ch in v)]
        if len(digits_only) == 1 and len(alnum) == 1:
            stats["format_valid"] += 1
            return alnum[0], "licence_details", None, stats
    if len(unique) > 1:
        return None, None, "ambiguous_candidate", stats
    return None, None, "no_candidate", stats


def _dedupe(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        key = _alnum_upper(value)
        if key in seen:
            continue
        seen.add(key)
        out.append(value)
    return out


def latest_extraction_data(
    conn: sqlite3.Connection, document_id: str, cache: dict[str, dict | None]
) -> dict | None:
    """Latest extraction id + effective fields (corrected wins) + card-field presence."""
    if document_id in cache:
        return cache[document_id]
    extraction_id = None
    row = conn.execute(
        "SELECT latest_extraction_id FROM documents WHERE id=?", (document_id,)
    ).fetchone()
    if row and row[0]:
        candidate_id = str(row[0])
        exists = conn.execute(
            "SELECT 1 FROM extractions WHERE id=? AND document_id=?",
            (candidate_id, document_id),
        ).fetchone()
        if exists:
            extraction_id = candidate_id
    if not extraction_id:
        row = conn.execute(
            "SELECT id FROM extractions WHERE document_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (document_id,),
        ).fetchone()
        extraction_id = str(row[0]) if row and row[0] else None
    if not extraction_id:
        cache[document_id] = None
        return None

    fields: dict[str, str] = {}
    has_card_field = False
    for name, value, corrected in conn.execute(
        "SELECT field_name, field_value, corrected_value FROM fields WHERE extraction_id=? ORDER BY rowid",
        (extraction_id,),
    ):
        name_s = str(name)
        if name_s == CARD_FIELD:
            has_card_field = True
        effective = corrected if corrected is not None else value
        effective = str(effective).strip() if effective is not None else ""
        if effective and name_s not in fields:
            fields[name_s] = effective
    data = {"id": extraction_id, "fields": fields, "has_card_field": has_card_field}
    cache[document_id] = data
    return data


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--db",
        default="/home/flak3dd/ocrdocs/data/app.db",
        help="OCRDocs SQLite database",
    )
    parser.add_argument(
        "--sidecar",
        default=None,
        help="rear-licences sidecar dir (default: <db dir>/rear_licences)",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="insert missing Driver Licence Card Number rows (default: dry run)",
    )
    args = parser.parse_args()

    db = Path(args.db)
    sidecar = Path(args.sidecar) if args.sidecar else db.resolve().parent / "rear_licences"
    index = sidecar / "index.jsonl"
    if not db.is_file() or not index.is_file():
        raise SystemExit("db and index.jsonl must exist")

    rows = [
        json.loads(line)
        for line in index.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]

    if args.apply:
        conn = sqlite3.connect(str(db), timeout=30)
    else:
        conn = sqlite3.connect(f"file:{db.resolve().as_posix()}?mode=ro", uri=True)
        conn.execute("PRAGMA query_only=ON")

    stats: Counter[str] = Counter()
    skips: Counter[str] = Counter()
    sources: Counter[str] = Counter()
    field_cache: dict[str, dict | None] = {}
    handled_extractions: set[str] = set()
    written = 0
    try:
        for row in rows:
            stats["rows_scanned"] += 1
            doc_id = row.get("documentId")
            if not doc_id:
                skips["no_document"] += 1
                continue
            extraction = latest_extraction_data(conn, str(doc_id), field_cache)
            if not extraction:
                skips["no_extraction"] += 1
                continue
            evidence = row.get("extractedFields")
            if not isinstance(evidence, dict):
                evidence = {}
            candidate, source, reason, cand_stats = choose_candidate(
                evidence, extraction["fields"]
            )
            stats["evidence_card_present"] += cand_stats["evidence_card_present"]
            stats["format_valid"] += cand_stats["format_valid"]
            stats["format_invalid"] += cand_stats["format_invalid"]
            if not candidate:
                skips[reason or "no_candidate"] += 1
                continue
            stats["candidates_found"] += 1
            sources[source or "unknown"] += 1
            extraction_id = extraction["id"]
            if extraction["has_card_field"]:
                skips["existing_field"] += 1
                continue
            if extraction_id in handled_extractions:
                skips["duplicate_in_run"] += 1
                continue
            handled_extractions.add(extraction_id)
            if args.apply:
                conn.execute(
                    "INSERT INTO fields (id, extraction_id, field_name, field_value, confidence, "
                    "validated, validation_status, approved) VALUES (?,?,?,?,?,?,?,?)",
                    (
                        str(uuid.uuid4()),
                        extraction_id,
                        CARD_FIELD,
                        candidate,
                        CARD_CONFIDENCE,
                        0,
                        "unverified",
                        0,
                    ),
                )
                written += 1
        if args.apply:
            conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    planned_writes = len(handled_extractions)
    report = {
        "mode": "apply" if args.apply else "dry-run",
        "rows_scanned": stats["rows_scanned"],
        "candidates_found": stats["candidates_found"],
        "format_valid": stats["format_valid"],
        "format_invalid": stats["format_invalid"],
        "evidence_card_present": stats["evidence_card_present"],
        "rows_written": written if args.apply else 0,
        "rows_would_write": planned_writes,
        "rows_skipped": sum(skips.values()),
        "skip_reasons": dict(sorted(skips.items())),
        "candidate_sources": dict(sorted(sources.items())),
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
