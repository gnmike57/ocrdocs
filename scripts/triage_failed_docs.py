#!/usr/bin/env python3
"""Read-only aggregate triage of failed OCR documents.

Prints a JSON report of counts only:
  * documents and jobs by status;
  * failed documents by MIME type and coarse error class;
  * failed jobs by coarse error class (regex-mapped, raw strings never printed);
  * per-MIME x error-class cross-tab;
  * failed documents that still carry a latest_extraction_id, or have no job row;
  * unassigned document count (same derived grouping rules as the server's
    identityService, implemented here without emitting any field values);
  * optional --sample-mime N: aggregate header/tail inspection of the first N
    failed originals to separate truncation/corruption from format mismatch.

Privacy and read-only contract:
  * SQLite is opened with URI mode=ro and PRAGMA query_only=ON; no writes.
  * Job error strings are mapped to fixed class labels; raw error text is never
    printed. Filenames, original paths, raw_text and field values never appear
    in the report. Only counts and fixed labels are emitted.
  * --sample-mime opens originals read-only and reads header/tail bytes only;
    paths and byte contents are never printed.

Usage:
  python scripts/triage_failed_docs.py
  python scripts/triage_failed_docs.py --db /path/to/app.db --json /tmp/triage.json
  python scripts/triage_failed_docs.py --sample-mime 500
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import struct
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from pathlib import Path

DEFAULT_DB = "/home/flak3dd/ocrdocs/data/app.db"

# ---------------------------------------------------------------------------
# Fixed error vocabulary. Each raw job error is mapped by regex to one label;
# unmatched strings become "other" without echoing any part of the raw text.
# ---------------------------------------------------------------------------
ERROR_CLASS_PATTERNS = (
    ("no_text_or_image", re.compile(r"no extractable text or usable image content", re.I)),
    ("no_text_detected", re.compile(r"no readable text detected", re.I)),
    (
        "decode_corrupt",
        re.compile(
            r"broken data stream when reading image file"
            r"|unrecognized data stream contents"
            r"|broken png file"
            r"|could not create decoder object",
            re.I,
        ),
    ),
    ("decode_truncated", re.compile(r"image file is truncated|truncated file read", re.I)),
    ("decode_frame_error", re.compile(r"failed to read next frame", re.I)),
    ("pdf_corrupt", re.compile(r"pdfium: data format error", re.I)),
    ("pdf_password", re.compile(r"pdfium: incorrect password error", re.I)),
    ("docx_invalid", re.compile(r"is not a word file", re.I)),
    ("encoding_error", re.compile(r"codec can't decode", re.I)),
    ("timeout", re.compile(r"pipeline exceeded .*timeout", re.I)),
    ("parked_resilience", re.compile(r"parked for review by the resilience ladder", re.I)),
    ("lease_expired", re.compile(r"worker lease expired", re.I)),
)
# Labels emitted for failed JOB rows (13 regex classes incl. fallback).
JOB_ERROR_CLASSES = tuple(label for label, _ in ERROR_CLASS_PATTERNS) + ("other",)
# Labels emitted for failed DOCUMENTS: job error classes plus two structural
# outcomes where a document-level error attribution cannot come from an error.
DOC_ERROR_CLASSES = JOB_ERROR_CLASSES + ("no_job_row", "no_job_error")


def classify_error(text: str) -> str:
    s = (text or "").strip()
    for label, pattern in ERROR_CLASS_PATTERNS:
        if pattern.search(s):
            return label
    return "other"


def norm_mime(value: str | None) -> str:
    m = (value or "").strip().lower()
    return m or "unknown"


def zero_filled(counter: Counter, labels: tuple[str, ...]) -> dict[str, int]:
    return {label: int(counter.get(label, 0)) for label in labels}


def connect_readonly(path: str) -> sqlite3.Connection:
    db_path = Path(path).expanduser().resolve()
    if not db_path.is_file():
        raise SystemExit("database not found")
    try:
        con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=30)
        con.execute("PRAGMA query_only = ON")
    except sqlite3.Error as exc:
        raise SystemExit(f"cannot open database read-only: {exc}") from exc
    return con


# ---------------------------------------------------------------------------
# Identity grouping port (server/services/identityService.ts + dobKey.ts +
# identityConsolidation.ts + identifierKey.ts). Used ONLY to produce aggregate
# unassigned-document counts, so it mirrors the server's derived grouping:
# exact family|given|dob buckets, consolidation, and identifier attachment of
# parked (dob-less) documents. No values leave this module.
# ---------------------------------------------------------------------------
_MONTHS = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7,
    "august": 8, "aug": 8, "september": 9, "sep": 9, "sept": 9, "october": 10,
    "oct": 10, "november": 11, "nov": 11, "december": 12, "dec": 12,
}


def _month_number(token: str) -> int | None:
    month = _MONTHS.get(token.lower().rstrip("."))
    return month if month and 1 <= month <= 12 else None


def _is_real_date(year: int, month: int, day: int) -> bool:
    if year < 1900 or year > 2100 or month < 1 or month > 12 or day < 1 or day > 31:
        return False
    try:
        date(year, month, day)
        return True
    except ValueError:
        return False


def _digits_only(value: str) -> str:
    return re.sub(r"[^0-9]", "", value)


def _expand_two_digit_year(two_digit: str) -> int:
    value = int(two_digit)
    return 2000 + value if value < 30 else 1900 + value


def is_reliable_dob(value: str) -> bool:
    raw = (value or "").strip()
    if not raw:
        return False
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4})$", raw)
    if m:
        day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return (
            1 <= day <= 31 and 1 <= month <= 12 and 1900 <= year <= 2100
            and (
                _is_real_date(year, month, day) if day > 12
                else _is_real_date(year, month, day) or _is_real_date(year, day, month)
            )
        )
    m = re.match(r"^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})$", raw)
    if m:
        return _is_real_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$", raw)
    if m:
        return _is_real_date(int(m.group(3)), _month_number(m.group(2)) or 0, int(m.group(1)))
    m = re.match(r"^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$", raw)
    if m:
        return _is_real_date(int(m.group(3)), _month_number(m.group(1)) or 0, int(m.group(2)))
    m = re.match(r"^(\d{1,2})([A-Za-z]{3,9})\.?(\d{4})$", raw)
    if m:
        return _is_real_date(int(m.group(3)), _month_number(m.group(2)) or 0, int(m.group(1)))
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2})$", raw)
    if m:
        day, month, year = int(m.group(1)), int(m.group(2)), _expand_two_digit_year(m.group(3))
        return (
            1 <= day <= 31 and 1 <= month <= 12
            and (
                _is_real_date(year, month, day) if day > 12
                else _is_real_date(year, month, day) or _is_real_date(year, day, month)
            )
        )
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s+(\d{2})$", raw)
    if m:
        return _is_real_date(
            _expand_two_digit_year(m.group(3)), _month_number(m.group(2)) or 0, int(m.group(1))
        )
    return False


def canonical_dob(value: str) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4})$", raw)
    if m:
        day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if day > 12 and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})$", raw)
    if m:
        year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$", raw)
    if m:
        day, month, year = int(m.group(1)), _month_number(m.group(2)), int(m.group(3))
        if month and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$", raw)
    if m:
        month, day, year = _month_number(m.group(1)), int(m.group(2)), int(m.group(3))
        if month and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^(\d{1,2})([A-Za-z]{3,9})\.?(\d{4})$", raw)
    if m:
        day, month, year = int(m.group(1)), _month_number(m.group(2)), int(m.group(3))
        if month and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2})$", raw)
    if m:
        day, month, year = int(m.group(1)), int(m.group(2)), _expand_two_digit_year(m.group(3))
        if day > 12 and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    m = re.match(r"^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s+(\d{2})$", raw)
    if m:
        day, month, year = int(m.group(1)), _month_number(m.group(2)), _expand_two_digit_year(m.group(3))
        if month and _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
        return _digits_only(raw)
    return _digits_only(raw)


def is_plausible_identity_dob(value: str) -> bool:
    canonical = canonical_dob(value)
    if len(canonical) != 8 or not re.fullmatch(r"\d{8}", canonical):
        return False
    youngest = datetime.now(timezone.utc).year - 16

    def plausible(year: int) -> bool:
        return 1900 <= year <= youngest

    return plausible(int(canonical[:4])) or plausible(int(canonical[4:]))


def loose_dob_key(value: str) -> str:
    raw = (value or "").strip()
    m = re.match(r"^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2}|\d{4})$", raw)
    if m:
        day, month = int(m.group(1)), int(m.group(2))
        year_text = m.group(3)
        year = int(year_text)
        if len(year_text) == 2:
            year = 2000 + year if year < 30 else 1900 + year
        if _is_real_date(year, month, day):
            return f"{year:04d}{month:02d}{day:02d}"
    return canonical_dob(raw)


def name_tokens(value: str) -> list[str]:
    s = unicodedata.normalize("NFKD", value or "")
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower()
    s = re.sub(r"[-'\u2019]", "", s)
    return [t for t in re.findall(r"[^\W\d_]+", s) if t]


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", (value or "").strip().lower())


def _normalize_name_key(value: str) -> str:
    return "".join(name_tokens(value))


def _levenshtein_at_most_one(a: str, b: str) -> bool:
    if a == b:
        return True
    if abs(len(a) - len(b)) > 1:
        return False
    i = j = edits = 0
    while i < len(a) and j < len(b):
        if a[i] == b[j]:
            i += 1
            j += 1
            continue
        edits += 1
        if edits > 1:
            return False
        if len(a) > len(b):
            i += 1
        elif len(b) > len(a):
            j += 1
        else:
            i += 1
            j += 1
    return edits + (len(a) - i) + (len(b) - j) <= 1


def _close_enough(a: str, b: str) -> str | bool:
    if a == b:
        return "exact"
    if min(len(a), len(b)) >= 5 and _levenshtein_at_most_one(a, b):
        return "fuzzy"
    return False


def _resplit_slash_name(given: str, family: str) -> tuple[str, str]:
    full = f"{given} {family}"
    if "/" not in full:
        return given, family
    segments = [s.strip() for s in full.split("/") if s.strip()]
    if len(segments) < 2:
        return given, family
    return " ".join(segments[:-1]), segments[-1]


def names_compatible(a: dict, b: dict) -> bool:
    ga_src, fa_src = _resplit_slash_name(a["given"], a["family"])
    gb_src, fb_src = _resplit_slash_name(b["given"], b["family"])
    ga, gb = name_tokens(ga_src), name_tokens(gb_src)
    fa, fb = "".join(name_tokens(fa_src)), "".join(name_tokens(fb_src))
    if not fa or not fb:
        return False
    if " ".join(sorted([*ga, fa])) == " ".join(sorted([*gb, fb])):
        return True
    family = _close_enough(fa, fb)
    if not family:
        return False
    if len(ga) == 0 or len(gb) == 0:
        return family == "exact"
    joined_a, joined_b = "".join(ga), "".join(gb)
    if joined_a == joined_b:
        return True
    if family == "fuzzy":
        return False
    if ga[0] == gb[0]:
        return True
    return _close_enough(joined_a, joined_b) == "fuzzy"


def _is_day_adjacent(a: str, b: str) -> bool:
    if a == b:
        return False
    if len(a) != 8 or len(b) != 8 or not a.isdigit() or not b.isdigit():
        return False
    if a[:6] != b[:6]:
        return False
    return abs(int(a[6:]) - int(b[6:])) <= 1


def _licence_key(value: str) -> str:
    cleaned = re.sub(r"\b(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\b", "", (value or "").upper())
    cleaned = re.sub(r"[^A-Z0-9]", "", cleaned)
    return cleaned if len(cleaned) >= 6 and re.search(r"\d", cleaned) else ""


def licence_keys_of(value: str) -> list[str]:
    out = []
    for part in re.split(r"[;,/]", value or ""):
        key = _licence_key(part)
        if key:
            out.append(key)
    return list(dict.fromkeys(out))


_COUNTRY_PREFIXES = ("AUS", "CHN", "NZL", "GBR", "CAN", "USA", "HKG", "SGP", "IND", "PHL", "VNM")
_PASSPORT_RE = re.compile(r"^[A-Z]{1,2}\d{6,8}$")
_LICENCE_RE = re.compile(r"^(?=.*\d)[A-Z0-9]{7,10}$")


def canonicalise_identifier(value: str) -> str:
    v = (value or "").strip().upper()
    v = re.split(r"[;/]", v)[0].strip()
    for prefix in _COUNTRY_PREFIXES:
        if v.startswith(prefix + " "):
            v = v[len(prefix) + 1:].strip()
            break
    return re.sub(r"[\s\-.]+", "", v)


def is_valid_passport(canonical: str) -> bool:
    return bool(canonical) and bool(_PASSPORT_RE.fullmatch(canonical))


def consolidate_buckets(buckets: list[dict]) -> dict[str, str]:
    parent = {b["id"]: b["id"] for b in buckets}

    def find(x: str) -> str:
        root = x
        while parent[root] != root:
            root = parent[root]
        parent[x] = root
        return root

    by_id = {b["id"]: b for b in buckets}

    def better(x: str, y: str) -> str:
        bx, by = by_id[x], by_id[y]
        if bx["size"] != by["size"]:
            return x if bx["size"] > by["size"] else y
        return x if x < y else y

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra == rb:
            return
        keep = better(ra, rb)
        parent[rb if keep == ra else ra] = keep

    by_dob: dict[str, list[dict]] = defaultdict(list)
    for b in buckets:
        by_dob[loose_dob_key(b["dob"])].append(b)

    def nameless(b: dict) -> bool:
        return len(name_tokens(b["given"])) == 0

    def shares_name_token(a: dict, b: dict) -> bool:
        tokens = set(name_tokens(a["given"]) + name_tokens(a["family"]))
        return any(t in tokens for t in name_tokens(b["given"]) + name_tokens(b["family"]))

    for same_dob in by_dob.values():
        named = [b for b in same_dob if not nameless(b)]
        for i in range(len(named)):
            for j in range(i + 1, len(named)):
                if names_compatible(named[i], named[j]):
                    union(named[i]["id"], named[j]["id"])
            a = named[i]
            if not a.get("ids"):
                continue
            for j in range(i + 1, len(named)):
                b = named[j]
                if b.get("ids") and (a["ids"] & b["ids"]) and shares_name_token(a, b):
                    union(a["id"], b["id"])
        for bare in (b for b in same_dob if nameless(b)):
            roots = {find(b["id"]) for b in named if names_compatible(bare, b)}
            if len(roots) == 1:
                union(bare["id"], next(iter(roots)))

    by_name: dict[str, list[dict]] = defaultdict(list)
    for b in buckets:
        if nameless(b):
            continue
        by_name[f"{_normalize_name_key(b['family'])}|{_normalize_name_key(b['given'])}"].append(b)
    for same_name in by_name.values():
        if len(same_name) < 2:
            continue
        for i in range(len(same_name)):
            for j in range(i + 1, len(same_name)):
                if _is_day_adjacent(loose_dob_key(same_name[i]["dob"]), loose_dob_key(same_name[j]["dob"])):
                    union(same_name[i]["id"], same_name[j]["id"])
    return {b["id"]: find(b["id"]) for b in buckets}


# Display names exactly as stored by the app's catalogue (src/data/bankFields.ts).
_GIVEN_FIELD = "Given Names / First Name"
_FAMILY_FIELD = "Family Name / Surname"
_DOB_FIELD = "Date of Birth (DOB)"
_LICENCE_FIELD = "Driver\u2019s Licence Details"
_PASSPORT_FIELD = "Passport / Travel Document"
_IDENTITY_FIELDS = (_GIVEN_FIELD, _FAMILY_FIELD, _DOB_FIELD, _LICENCE_FIELD, _PASSPORT_FIELD)


def effective_field(fields: list[tuple], name: str) -> str:
    for field_name, field_value, corrected_value in fields:
        if field_name != name:
            continue
        value = corrected_value if corrected_value is not None else field_value
        value = value or ""
        if value:
            return value.strip()
    return ""


def compute_unassigned(con: sqlite3.Connection) -> dict[str, int]:
    """Count documents parked as unassigned by the derived identity grouping.

    Mirrors buildGroups() in server/services/identityService.ts: a document is
    grouped when its latest extraction has a family name and a reliable,
    plausible DOB; otherwise it is parked, then attached only if a single
    profile shares one of its format-valid licence/passport numbers and a name
    token. Returns counts by document status plus a total.
    """
    docs = con.execute("SELECT id, status, latest_extraction_id FROM documents").fetchall()
    placeholders = ",".join("?" for _ in _IDENTITY_FIELDS)
    fields_by_extraction: dict[str, list[tuple]] = defaultdict(list)
    for extraction_id, field_name, field_value, corrected_value in con.execute(
        f"""SELECT f.extraction_id, f.field_name, f.field_value, f.corrected_value
            FROM fields f
            WHERE f.extraction_id IN (
                SELECT latest_extraction_id FROM documents WHERE latest_extraction_id IS NOT NULL
            ) AND f.field_name IN ({placeholders})""",
        _IDENTITY_FIELDS,
    ):
        fields_by_extraction[extraction_id].append((field_name, field_value, corrected_value))

    exact: dict[str, dict] = {}
    parked: list[tuple[str, str, list[tuple]]] = []
    for doc_id, status, latest_extraction_id in docs:
        fields = fields_by_extraction.get(latest_extraction_id, []) if latest_extraction_id else []
        if not latest_extraction_id:
            parked.append((doc_id, status, fields))
            continue
        given = effective_field(fields, _GIVEN_FIELD)
        family = effective_field(fields, _FAMILY_FIELD)
        dob = effective_field(fields, _DOB_FIELD)
        if not family or not dob or not is_reliable_dob(dob) or not is_plausible_identity_dob(dob):
            parked.append((doc_id, status, fields))
            continue
        key = f"{normalize_text(family)}|{normalize_text(given)}|{canonical_dob(dob)}"
        identity_id = hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]
        group = exact.get(identity_id)
        if group is None:
            exact[identity_id] = {
                "id": identity_id, "given": given, "family": family, "dob": dob, "docs": [fields],
            }
        else:
            group["docs"].append(fields)

    bucket_identifiers: dict[str, set[str]] = {}
    for identity_id, group in exact.items():
        ids: set[str] = set()
        for fields in group["docs"]:
            ids.update(licence_keys_of(effective_field(fields, _LICENCE_FIELD)))
            passport = canonicalise_identifier(effective_field(fields, _PASSPORT_FIELD))
            if is_valid_passport(passport):
                ids.add(passport)
        if ids:
            bucket_identifiers[identity_id] = ids

    buckets = [
        {
            "id": identity_id, "given": group["given"], "family": group["family"],
            "dob": group["dob"], "size": len(group["docs"]),
            "ids": bucket_identifiers.get(identity_id),
        }
        for identity_id, group in exact.items()
    ]
    cluster_of = consolidate_buckets(buckets)
    members: dict[str, list[str]] = defaultdict(list)
    for identity_id in exact:
        members[cluster_of.get(identity_id, identity_id)].append(identity_id)
    cluster_identifiers: dict[str, set[str]] = defaultdict(set)
    for identity_id, ids in bucket_identifiers.items():
        cluster_identifiers[cluster_of.get(identity_id, identity_id)] |= ids

    unassigned_status: Counter = Counter()
    for _doc_id, status, fields in parked:
        given_tokens = name_tokens(effective_field(fields, _GIVEN_FIELD))
        family_tokens = name_tokens(effective_field(fields, _FAMILY_FIELD))
        doc_ids = set(licence_keys_of(effective_field(fields, _LICENCE_FIELD)))
        passport = canonicalise_identifier(effective_field(fields, _PASSPORT_FIELD))
        if is_valid_passport(passport):
            doc_ids.add(passport)
        attached = False
        if given_tokens and family_tokens and doc_ids:
            candidates: set[str] = set()
            for root, ids in cluster_identifiers.items():
                if not (doc_ids & ids):
                    continue
                for member in members[root]:
                    bucket = exact[member]
                    tokens = set(name_tokens(bucket["given"]) + name_tokens(bucket["family"]))
                    if any(t in tokens for t in given_tokens) or any(t in tokens for t in family_tokens):
                        candidates.add(root)
                        break
            attached = len(candidates) == 1
        if not attached:
            unassigned_status[status] += 1

    result = {
        "extracted": int(unassigned_status.get("extracted", 0)),
        "failed": int(unassigned_status.get("failed", 0)),
    }
    for status, count in sorted(unassigned_status.items()):
        if status not in result:
            result[status] = int(count)
    result["total"] = int(sum(unassigned_status.values()))
    return result


# ---------------------------------------------------------------------------
# Optional --sample-mime header/tail inspection (read-only, aggregate only).
# ---------------------------------------------------------------------------
EXPECTED_MAGIC_BY_MIME = {
    "image/jpeg": "jpeg",
    "image/png": "png",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/gif": "gif",
    "image/tiff": "tiff",
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "zip",
}
SAMPLE_STATES = (
    "tail_ok",
    "tail_truncated",
    "tail_undetermined",
    "header_mismatch",
    "declared_mime_unmapped",
    "empty",
    "unreadable",
)


def detect_magic(head: bytes) -> str:
    if head[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if head[:2] == b"BM":
        return "bmp"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "tiff"
    if head[:5] == b"%PDF-":
        return "pdf"
    if head[:4] == b"PK\x03\x04":
        return "zip"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return "iso_bmff"
    return "unknown"


def inspect_original(path: str, mime: str) -> tuple[str, str]:
    """Classify one original file by header magic + tail end-marker/structure.

    Returns (integrity_state, detected_magic). Never raises on file errors and
    never exposes path or bytes.
    """
    try:
        size = os.path.getsize(path)
        if size == 0:
            return "empty", "empty"
        with open(path, "rb") as handle:
            head = handle.read(64)
            tail_length = min(1024, size)
            handle.seek(size - tail_length)
            tail = handle.read(tail_length)
    except OSError:
        return "unreadable", "unreadable"

    magic = detect_magic(head)
    expected = EXPECTED_MAGIC_BY_MIME.get(norm_mime(mime))
    if expected is None:
        return "declared_mime_unmapped", magic
    if magic != expected:
        return "header_mismatch", magic
    if magic == "jpeg":
        return ("tail_ok" if b"\xff\xd9" in tail else "tail_truncated"), magic
    if magic == "png":
        return ("tail_ok" if b"IEND" in tail else "tail_truncated"), magic
    if magic == "webp":
        if len(head) >= 8:
            riff_size = struct.unpack("<I", head[4:8])[0]
            if size < riff_size + 8:
                return "tail_truncated", magic
            return "tail_ok", magic
        return "tail_undetermined", magic
    if magic == "bmp":
        if len(head) >= 6:
            declared_size = struct.unpack("<I", head[2:6])[0]
            if declared_size > 0 and size < declared_size:
                return "tail_truncated", magic
            return "tail_ok", magic
        return "tail_undetermined", magic
    if magic == "pdf":
        return ("tail_ok" if b"%%EOF" in tail else "tail_truncated"), magic
    if magic == "zip":
        return ("tail_ok" if b"PK\x05\x06" in tail else "tail_truncated"), magic
    return "tail_undetermined", magic


def sample_failed_originals(
    con: sqlite3.Connection, limit: int, doc_error_class: dict[str, str]
) -> dict:
    rows = con.execute(
        """SELECT id, mime_type, original_path FROM documents
           WHERE status = 'failed' ORDER BY id LIMIT ?""",
        (limit,),
    ).fetchall()
    state_totals: Counter = Counter()
    magic_totals: Counter = Counter()
    by_mime_state: dict[str, Counter] = defaultdict(Counter)
    by_mime_magic: dict[str, Counter] = defaultdict(Counter)
    by_error_state: dict[str, Counter] = defaultdict(Counter)

    for doc_id, mime_value, original_path in rows:
        mime = norm_mime(mime_value)
        state, magic = inspect_original(original_path or "", mime)
        state_totals[state] += 1
        magic_totals[magic] += 1
        by_mime_state[mime][state] += 1
        by_mime_magic[mime][magic] += 1
        by_error_state[doc_error_class.get(doc_id, "no_job_row")][state] += 1

    return {
        "requested": int(limit),
        "inspected": len(rows),
        "state_totals": zero_filled(state_totals, SAMPLE_STATES),
        "magic_totals": {k: int(v) for k, v in sorted(magic_totals.items())},
        "by_mime_state": {
            mime: zero_filled(counter, SAMPLE_STATES)
            for mime, counter in sorted(by_mime_state.items())
        },
        "by_mime_magic": {
            mime: {k: int(v) for k, v in sorted(counter.items())}
            for mime, counter in sorted(by_mime_magic.items())
        },
        "by_error_class_state": {
            label: zero_filled(counter, SAMPLE_STATES)
            for label, counter in sorted(by_error_state.items())
        },
    }


def build_report(con: sqlite3.Connection, sample_mime: int) -> dict:
    documents_by_status: Counter = Counter()
    jobs_by_status: Counter = Counter()
    failed_ids: list[str] = []
    mime_by_doc: dict[str, str] = {}
    with_latest_extraction = 0

    for doc_id, status, mime_value, latest_extraction_id in con.execute(
        "SELECT id, status, mime_type, latest_extraction_id FROM documents"
    ):
        documents_by_status[status] += 1
        if status == "failed":
            failed_ids.append(doc_id)
            mime_by_doc[doc_id] = norm_mime(mime_value)
            if latest_extraction_id is not None and str(latest_extraction_id).strip() != "":
                with_latest_extraction += 1

    failed_id_set = set(failed_ids)
    jobs_by_doc: dict[str, list[tuple[str, str, str, str]]] = defaultdict(list)
    failed_jobs_by_class: Counter = Counter()
    failed_jobs_total = 0
    failed_jobs_without_error = 0
    failed_jobs_on_nonfailed = 0

    for job_id, doc_id, status, error, completed_at, started_at in con.execute(
        "SELECT id, document_id, status, error, completed_at, started_at FROM jobs"
    ):
        jobs_by_status[status] += 1
        if status != "failed":
            continue
        failed_jobs_total += 1
        if doc_id not in failed_id_set:
            failed_jobs_on_nonfailed += 1
        error_text = (error or "").strip()
        if not error_text:
            failed_jobs_without_error += 1
        else:
            failed_jobs_by_class[classify_error(error_text)] += 1
        if doc_id in failed_id_set:
            jobs_by_doc[doc_id].append(
                (completed_at or "", started_at or "", job_id, error_text)
            )

    # Attribute each failed document to its latest errored job (ordered by
    # completed_at, started_at, id), or to a structural label when there is no
    # job row / no error text. This keeps per-mime cross-tabs summing to the
    # failed-document total.
    doc_error_class: dict[str, str] = {}
    documents_by_class: Counter = Counter()
    job_row_distribution: Counter = Counter()
    without_job_row = 0
    for doc_id in failed_ids:
        rows = jobs_by_doc.get(doc_id, [])
        job_row_distribution[str(len(rows))] += 1
        if not rows:
            without_job_row += 1
            label = "no_job_row"
        else:
            with_error = [row for row in rows if row[3]]
            if not with_error:
                label = "no_job_error"
            else:
                latest = max(with_error, key=lambda row: (row[0], row[1], row[2]))
                label = classify_error(latest[3])
        doc_error_class[doc_id] = label
        documents_by_class[label] += 1

    mime_counts: Counter = Counter()
    mime_error_nested: dict[str, Counter] = defaultdict(Counter)
    for doc_id in failed_ids:
        mime = mime_by_doc[doc_id]
        mime_counts[mime] += 1
        mime_error_nested[mime][doc_error_class[doc_id]] += 1

    mime_error_cross = {
        mime: zero_filled(mime_error_nested.get(mime, Counter()), DOC_ERROR_CLASSES)
        for mime in sorted(mime_counts)
    }

    totals = {
        "documents": int(sum(documents_by_status.values())),
        "jobs": int(sum(jobs_by_status.values())),
        "extractions": int(con.execute("SELECT COUNT(*) FROM extractions").fetchone()[0]),
    }

    report = {
        "totals": totals,
        "documents_by_status": {k: int(v) for k, v in sorted(documents_by_status.items())},
        "jobs_by_status": {k: int(v) for k, v in sorted(jobs_by_status.items())},
        "failed_jobs_by_status": {"failed": int(failed_jobs_total)},
        "failed_jobs_total": int(failed_jobs_total),
        "failed_jobs_without_error_text": int(failed_jobs_without_error),
        "failed_jobs_on_nonfailed_documents": int(failed_jobs_on_nonfailed),
        "failed_jobs_by_error_class": zero_filled(failed_jobs_by_class, JOB_ERROR_CLASSES),
        "failed_documents_by_error_class": zero_filled(documents_by_class, DOC_ERROR_CLASSES),
        "failed_documents_by_mime_type": {k: int(v) for k, v in sorted(mime_counts.items())},
        "failed_documents_by_mime_error_class": mime_error_cross,
        "failed_documents_job_row_distribution": {
            k: int(job_row_distribution[k]) for k in sorted(job_row_distribution, key=int)
        },
        "failed_documents_with_latest_extraction_id": int(with_latest_extraction),
        "failed_documents_without_job_row": int(without_job_row),
        "unassigned_documents": compute_unassigned(con),
    }
    if sample_mime > 0:
        report["sample_mime"] = sample_failed_originals(con, sample_mime, doc_error_class)
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only aggregate triage of failed OCR documents.")
    parser.add_argument("--db", default=DEFAULT_DB, help=f"SQLite database path (default: {DEFAULT_DB})")
    parser.add_argument("--json", metavar="PATH", help="optional path to write the JSON report")
    parser.add_argument(
        "--sample-mime",
        type=int,
        default=0,
        metavar="N",
        help="inspect header/tail bytes of the first N failed originals (0 disables; read-only)",
    )
    args = parser.parse_args()
    if args.sample_mime < 0:
        parser.error("--sample-mime must be >= 0")

    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    con = connect_readonly(args.db)
    try:
        report = build_report(con, args.sample_mime)
    finally:
        con.close()

    payload = json.dumps(report, indent=2, sort_keys=True)
    if args.json:
        output_path = Path(args.json).expanduser()
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
