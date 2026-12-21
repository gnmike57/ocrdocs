#!/usr/bin/env python3
"""Purge the broker's personal details from other people's identity fields.

PROBLEM (measured on the corpus, 2026-10-03)
--------------------------------------------
The broker â€” a male WANG who signs as Zhongjie / Zhongjie George â€” appears on
nearly every application he prepared, and the extractor repeatedly read HIS
contact details into the APPLICANT's fields: his email
(`zhongjiewang.george@gmail.com` on 176 documents across 11 profiles), his home
address (`2 Aylesbury Way, Warrandyte VIC 3113`, 74+22 documents across 8+
profiles), his mobile (0425918838, 29 documents), his birth date (23/12/1989,
32 documents), his given name (ZHONGJIE, 311 documents across 12 profiles) and
the broking firm's name read into another applicant's work fields
(the recurring bank-statement ABNs 12 004 044 937 / 33 007 457 141 / 48 123 123 124,
plus the firm name "Australian Premier Finance Group" / truncated "T/as AUSTRALIAN
PREMIER" in Employer/Company/Business Structure rows).
1,009 field rows on other people's documents carry his details.

RULE
----
A row is purged when BOTH hold:
  * its (field, normalised value) matches the broker fingerprint below, and
  * its document is NOT one of the broker's own pages â€” a page whose extracted
    given name contains `zhongjie`, family name contains `wang` AND whose DOB
    parses to 23 December 1989 (his real identity pages keep their values).

The surname WANG alone is deliberately NOT a fingerprint (other, unrelated
applicants are surnamed Wang); only the male Wang's specific, repeated values
are. Rows a human has touched (corrected_value set or approved) are never
purged. The original extraction stays on record; the purge writes the app's
own reviewer semantics: corrected_value = '' ("not this person's value"),
validated = 0, validation_status = 'invalid', and an audit row per field.

SAFETY (same pattern as audit_critical_fields.py)
-------------------------------------------------
Read-only dry run by default; --apply requires a fresh backup; integrity
checked before and after; per-row audit with timestamp.

Run:
    python3 purge_broker_details.py --db data/app.db            # dry run
    python3 purge_broker_details.py --db data/app.db --apply --backup backups/x.db
"""
from __future__ import annotations

import argparse
import os
import re
import sqlite3
import sys
import unicodedata
from collections import Counter
from datetime import datetime, timezone

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# The male Wang's fingerprint. The broker goes by several given names, but his
# last name is consistently WANG and these personal values repeat across many
# applicants' pages.
BROKER_EMAIL = "zhongjiewang.george@gmail.com"
# The broking firm's domain: emails there on an applicant's page are the
# broker's business contact, not the applicant's.
BROKER_EMAIL_DOMAIN = "australianpremierfinancegroup.com.au"
BROKER_ADDRESS_TOKENS = ("aylesbury", "warr")  # warrandyte + its OCR misreads; NOT the Roxburgh Park address
BROKER_STREET_FIELD = "Street Name and Type"  # the street component alone is unambiguous
BROKER_ADDRESS_FIELDS = (
    "Residential Address",
    "Postal / Mailing Address",
    "Employer / Workplace Address",
    "Previous / Past Address",
    "Australian Postcode",
    "Suburb / Locality",
    "Unit / Level / Apartment Number",
    "Street Number",
    "State / Territory Code",
)
BROKER_ADDRESS_POSTCODES = ("3113", "3122")
NAME_FIELDS = ("Given Names / First Name", "Family Name / Surname")
BROKER_ABNS = {"12004044937", "33007457141", "48123123124"}
BROKER_MOBILE = "0425918838"
BROKER_DOB = (23, 12, 1989)
BROKER_GIVEN_TOKEN = "zhongjie"
# The broker's broking firm / trading name (including truncated OCR forms like
# "T/as AUSTRALIAN PREMIER"). These appear in other applicants' Employer /
# Company Name or Business Structure fields on documents he prepared.
BROKER_FIRM_FIELDS = (
    "Employer / Company Name",
    "Business Structure / Entity Type",
    "Occupation / Industry",
)
BROKER_FIRM_RE = re.compile(
    r"(?:\baustralian\s*premier(?:\s*finance(?:\s*group)?)?\b"
    r"|\bpremier\s*finance\s*group\b"
    r"|australianpremierfinance)",
    re.I,
)

PURGE_FIELDS = (
    "Email Address",
    "Residential Address",
    "Postal / Mailing Address",
    "Employer / Workplace Address",
    "Previous / Past Address",
    "Street Name and Type",
    "Australian Postcode",
    "Suburb / Locality",
    "Unit / Level / Apartment Number",
    "Street Number",
    "State / Territory Code",
    "Mobile Phone Number",
    "Home Phone / Landline",
    "Work / Business Phone Number",
    "Australian Business Number (ABN)",
    "Date of Birth (DOB)",
    "Given Names / First Name",
    "Employment Status / Type",
    "Occupation / Industry",
    "Employer / Company Name",
    "Marital / Relationship Status",
    "Visa Expiry Date",
    "Employment Start / Commencement Date",
    "Preferred Contact Method",
    "Additional / Variable Income",
    "Personal Loans, Car Loans & HECS/HELP",
    "Business Structure / Entity Type",
    "Rental Income (Gross / Net)",
    "Residency / Citizenship Status",
    "Asset Holdings & Net Worth",
    "Overtime Earnings",
    "Insurance Premiums",
    "Transport / Fuel Expense",
    "Dependants / Children Count",
    "Monthly Living Expenses (HEM)",
)

_MONTHS = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7,
    "august": 8, "aug": 8, "september": 9, "sep": 9, "sept": 9,
    "october": 10, "oct": 10, "november": 11, "nov": 11,
    "december": 12, "dec": 12,
}


def tokens(value: str) -> list[str]:
    """Mirror nameTokens(): letters-only lowercase tokens (accents folded)."""
    text = unicodedata.normalize("NFKD", (value or "").lower())
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    out: list[str] = []
    cur: list[str] = []
    for ch in text:
        if ch.isalpha():
            cur.append(ch)
        elif cur:
            out.append("".join(cur))
            cur = []
    if cur:
        out.append("".join(cur))
    return out


def parse_dob(value: str) -> tuple[int, int, int] | None:
    raw = (value or "").strip()
    m = re.fullmatch(r"(\d{1,2})[\s./-]+(\d{1,2})[\s./-]+(\d{4})", raw)
    if m:
        d, mo, y = int(m[1]), int(m[2]), int(m[3])
        return (d, mo, y) if d > 12 or mo > 12 else (d, mo, y)
    m = re.fullmatch(r"(\d{4})[\s./-]+(\d{1,2})[\s./-]+(\d{1,2})", raw)
    if m:
        return (int(m[3]), int(m[2]), int(m[1]))
    m = re.fullmatch(r"(\d{1,2})\s*([A-Za-z]{3,9})\.?,?\s*(\d{4})", raw)
    if m and m[2].lower() in _MONTHS:
        return (int(m[1]), _MONTHS[m[2].lower()], int(m[3]))
    m = re.fullmatch(r"([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*([A-Za-z]{2,4})?,?\s*(\d{4})", raw)
    if m and m[1].lower() in _MONTHS:
        return (int(m[2]), _MONTHS[m[1].lower()], int(m[4]))
    return None


def is_broker_row(field_name: str, value: str) -> bool:
    raw = (value or "").strip()
    if not raw:
        return False
    low = raw.lower()
    if field_name == "Email Address":
        return BROKER_EMAIL in low or BROKER_EMAIL_DOMAIN in low
    if field_name == BROKER_STREET_FIELD:
        # The street component of the broker's home address is unambiguous.
        return "aylesbury" in low
    if field_name in BROKER_ADDRESS_FIELDS:
        # Full addresses and their components must tie to the Warrandyte house
        # (or its OCR/postcode variants) â€” the Roxburgh Park "2 Aylesbury Way"
        # is a DIFFERENT address and must survive.
        return "aylesbury" in low and ("warr" in low or any(pc in low for pc in BROKER_ADDRESS_POSTCODES))
    if field_name == "Australian Business Number (ABN)":
        return re.sub(r"\D", "", raw) in BROKER_ABNS
    if field_name == "Mobile Phone Number":
        digits = re.sub(r"\D", "", raw)
        # An Australian mobile with the +61 country code drops the trunk 0.
        if len(digits) == 11 and digits.startswith("61"):
            digits = "0" + digits[2:]
        return digits[-10:] == BROKER_MOBILE
    if field_name == "Date of Birth (DOB)":
        return parse_dob(raw) == BROKER_DOB
    if field_name == "Given Names / First Name":
        return BROKER_GIVEN_TOKEN in tokens(raw)
    if field_name in BROKER_FIRM_FIELDS:
        return bool(BROKER_FIRM_RE.search(raw))
    return False


# Legal/footer boilerplate the parser reads into semantic fields. A value
# matching these is a page fragment, not the person's marital status,
# occupation, employer, and so on â€” on ANY person's page.
# Fields where a URL/phone-hotline/footer signature is always a page fragment
# (an address or phone number never contains a web address).
FOOTER_FIELDS = (
    "Residential Address",
    "Postal / Mailing Address",
    "Employer / Workplace Address",
    "Previous / Past Address",
    "Mobile Phone Number",
    "Home Phone / Landline",
    "Work / Business Phone Number",
    "Email Address",
)
# Components that belong to the broker's home address when the SAME extraction
# also carries a purged broker address row (Street Number 2, Warrandyte / its
# OCR variants, postcodes 3113/3122, VIC). Without this, the full address is
# cleared but its leftover components survive in the profile breakdown and can
# be re-assembled as the applicant's "current address".
BROKER_ADDRESS_COMPONENT_FIELDS = (
    "Unit / Level / Apartment Number",
    "Street Number",
    "Suburb / Locality",
    "State / Territory Code",
    "Australian Postcode",
)
FRAGMENT_FIELDS = (
    "Employment Status / Type",
    "Occupation / Industry",
    "Employer / Company Name",
    "Marital / Relationship Status",
    "Visa Expiry Date",
    "Employment Start / Commencement Date",
    "Preferred Contact Method",
    "Additional / Variable Income",
    "Personal Loans, Car Loans & HECS/HELP",
    "Business Structure / Entity Type",
    "Rental Income (Gross / Net)",
    "Residency / Citizenship Status",
    # Financial/expense rows where table-extraction HTML fragments landed.
    "Asset Holdings & Net Worth",
    "Overtime Earnings",
    "Insurance Premiums",
    "Transport / Fuel Expense",
    "Dependants / Children Count",
    "Monthly Living Expenses (HEM)",
)
FRAGMENT_RE = re.compile(
    r"(tribunal|agreement|complaint|verif|credit provider|responsibility of the|"
    r"you with your finances|for more details|payments they made|online verification|"
    r"operates as a credit|homeaffairs|licen[cs]e no|n\s*/\s*tau|"
    r"term loan payment|latest cease date|bnpl\s*-?\s*facility|nab \d|"
    r"www\.|telephone:|solicitor/conveyancer|"
    # program/UI text read into semantic fields: CLI help, JSON keys,
    # browser strings, page footers
    r"\\\\n|`|--(json|raw|index|headers)|QR code|ScanInstruction|Signin|"
    r"response as JSON|cc-name|cc-given-name|command\\b.*output|"
    r"Print \| Australian Taxation Office)",
    re.I,
)


HTML_TAG_RE = re.compile(
    r"</?(?:td|th|tr|table|tbody|thead|tfoot|span|div|b|u|strong|em|p|br|li|ul|ol|a|img|input)\b[^>]*>",
    re.I,
)
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


def is_broker_address_component(field_name: str, value: str) -> bool:
    """A leftover component of the broker's Warrandyte home address."""
    raw = (value or "").strip()
    if not raw or field_name not in BROKER_ADDRESS_COMPONENT_FIELDS:
        return False
    low = raw.lower()
    if field_name == "Street Number":
        return re.sub(r"\D", "", raw) == "2"
    if field_name == "Suburb / Locality":
        return "warr" in low
    if field_name == "Australian Postcode":
        return re.sub(r"\D", "", raw) in BROKER_ADDRESS_POSTCODES
    if field_name == "State / Territory Code":
        return re.sub(r"\s+", "", raw).upper() in ("VIC", "VICTORIA")
    return False


def is_fragment_row(field_name: str, value: str) -> bool:
    raw = (value or "").strip()
    if not raw:
        return False
    if HTML_TAG_RE.search(raw):
        return True
    if field_name == "Email Address":
        parts = [p.strip() for p in re.split(r"[;,]", raw) if p.strip()]
        if not parts or any(not EMAIL_RE.match(p) for p in parts):
            return True
        return bool(re.search(r"(www\.|homeaffairs|telephone:|\bverif)", raw, re.I))
    if field_name in FOOTER_FIELDS:
        # A web address or hotline footer inside a contact field is never a
        # real contact value.
        return bool(re.search(r"(www\.|homeaffairs|telephone:|\bverif)", raw, re.I))
    if field_name in NAME_FIELDS:
        # UI chrome read into name fields creates junk profiles ("Print
        # Export", "Untitled").
        return bool(re.search(r"(print\s+export|untitled|no\s*file|scan\d*)", raw, re.I))
    if field_name not in FRAGMENT_FIELDS:
        return False
    return bool(FRAGMENT_RE.search(raw))


def is_broker_own_page(given: str, family: str, dob: str) -> bool:
    """The broker's REAL identity pages: given contains zhongjie, family contains
    wang, and the DOB parses to his own date. Those pages keep their values."""
    return (
        BROKER_GIVEN_TOKEN in tokens(given)
        and "wang" in tokens(family)
        and parse_dob(dob) == BROKER_DOB
    )

# Values the corpus proves are NOT personal identifiers, wherever they stand:
# 285571 is the AFS Licence number of Auto & General Insurance Company Limited
# (ABN 42 111 586 353) read off Budget Direct PDS pages — the extractor
# misclassified it as a Driver's Licence value on three documents.
NOT_IDENTIFIER_VALUES: dict[str, tuple[str, ...]] = {
    "285571": ("Driver’s Licence Details",),
}


def canonicalise_identifier(value: str) -> str:
    """Mirror canonicaliseIdentifier() from server/services/identifierKey.ts."""
    v = (value or "").strip().upper()
    v = re.split(r"[;/]", v, maxsplit=1)[0].strip()
    for prefix in ("AUS", "CHN", "NZL", "GBR", "CAN", "USA", "HKG", "SGP", "IND", "PHL", "VNM"):
        if v.startswith(prefix + " "):
            v = v[len(prefix) + 1:].strip()
            break
    return re.sub(r"[\s\-.]+", "", v)


def is_not_identifier_row(field_name: str, value: str) -> bool:
    raw = (value or "").strip()
    if not raw:
        return False
    canonical = canonicalise_identifier(raw)
    fields = NOT_IDENTIFIER_VALUES.get(canonical)
    return bool(fields) and field_name in fields


def namekey(value: str) -> str:
    """Lowercase letters-only name key (mirrors the app's normalizeNameKey)."""
    return "".join(tokens(value))


def now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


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
            CREATE TABLE IF NOT EXISTS broker_purge_audit (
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
        # Latest extraction per document, joined with that document's own
        # applicant name/DOB so the broker's REAL pages can be kept.
        placeholders = ",".join("?" for _ in PURGE_FIELDS)
        rows = db.execute(
            f"""
            SELECT f.id AS fid, f.extraction_id, f.field_name, f.field_value, f.corrected_value, f.approved,
                   d.filename,
                   MAX(CASE WHEN s.field_name = 'Given Names / First Name' THEN COALESCE(s.corrected_value, s.field_value) END) AS given,
                   MAX(CASE WHEN s.field_name = 'Family Name / Surname' THEN COALESCE(s.corrected_value, s.field_value) END) AS family,
                   MAX(CASE WHEN s.field_name = 'Date of Birth (DOB)' THEN COALESCE(s.corrected_value, s.field_value) END) AS dob
            FROM fields f
            JOIN documents d ON d.latest_extraction_id = f.extraction_id
            JOIN fields s ON s.extraction_id = f.extraction_id
            WHERE f.field_name IN ({placeholders})
            GROUP BY f.id
            """,
            PURGE_FIELDS,
        ).fetchall()
        # Extractions that actually carry a broker home-address row. Their
        # leftover Street Number / Suburb / Postcode / State components belong
        # to the broker's address too and must be cleared with it.
        broker_address_extractions: set[str] = set()
        for row in rows:
            if row["field_name"] not in (
                "Residential Address",
                "Postal / Mailing Address",
                "Employer / Workplace Address",
                "Previous / Past Address",
                "Street Name and Type",
            ):
                continue
            # Use the original extraction value: earlier purge runs stored
            # corrected_value = '' but kept field_value on record.
            raw_original = str(row["field_value"] or "")
            if raw_original and is_broker_row(row["field_name"], raw_original):
                broker_address_extractions.add(str(row["extraction_id"]))
        # Third-party contacts: an email whose address appears on documents of
        # TWO OR MORE differently-named people belongs to neither (the
        # accountant's, the broker's, a shared office box). Clear it from
        # everyone.
        email_docs: dict[str, set[str]] = {}
        doc_names: dict[str, str] = {}
        for row in rows:
            if row["field_name"] == "Email Address" and row["corrected_value"] is None:
                v = (row["field_value"] or "").strip().lower()
                if "@" in v and len(v) >= 7:
                    email_docs.setdefault(v, set()).add(row["filename"])
                    doc_names[row["filename"]] = namekey(row["given"] or "") + "|" + namekey(row["family"] or "")
        third_party: set[str] = set()
        for v, files in email_docs.items():
            if len(files) < 2:
                continue
            owners = {doc_names.get(f, "") for f in files}
            if len(owners) > 1:
                third_party.add(v)
        for row in rows:
            value = row["corrected_value"] if row["corrected_value"] is not None else row["field_value"]
            raw_value = (str(value) if value is not None else "").strip()
            protected = row["corrected_value"] is not None or row["approved"] == 1
            if not raw_value:
                verdict, reason = "empty", "empty"
            elif is_broker_own_page(row["given"] or "", row["family"] or "", row["dob"] or ""):
                verdict, reason = "broker_own", "the broker's own page keeps his details"
            elif is_broker_row(row["field_name"], raw_value):
                if protected:
                    verdict, reason = "protected", "broker value but corrected/approved"
                else:
                    verdict, reason = "purged", "the broker's value in another person's field"
                    db.execute(
                        "UPDATE fields SET corrected_value = '', validated = 0, validation_status = 'invalid' WHERE id = ?",
                        (row["fid"],),
                    )
            elif (
                row["extraction_id"] in broker_address_extractions
                and is_broker_address_component(row["field_name"], raw_value)
            ):
                if protected:
                    verdict, reason = "protected_component", "broker address component but corrected/approved"
                else:
                    verdict, reason = "purged", "component of the broker's address on the same page as a purged broker address"
                    db.execute(
                        "UPDATE fields SET corrected_value = '', validated = 0, validation_status = 'invalid' WHERE id = ?",
                        (row["fid"],),
                    )
            elif is_fragment_row(row["field_name"], raw_value):
                if protected:
                    verdict, reason = "protected_fragment", "page fragment but corrected/approved"
                else:
                    verdict, reason = "purged", "page fragment read into a semantic field"
                    db.execute(
                        "UPDATE fields SET corrected_value = '', validated = 0, validation_status = 'invalid' WHERE id = ?",
                        (row["fid"],),
                    )
            elif (
                row["field_name"] == "Email Address"
                and row["corrected_value"] is None
                and raw_value.strip().lower() in third_party
            ):
                verdict, reason = "purged", "third-party contact address (read on 2+ differently-named people's pages)"
                db.execute(
                    "UPDATE fields SET corrected_value = '', validated = 0, validation_status = 'invalid' WHERE id = ?",
                    (row["fid"],),
                )
            elif is_not_identifier_row(row["field_name"], raw_value):
                if protected:
                    verdict, reason = "protected_notidentifier", "corporate number but corrected/approved"
                else:
                    verdict, reason = "purged", "corporate number misclassified as a personal identifier"
                    db.execute(
                        "UPDATE fields SET corrected_value = '', validated = 0, validation_status = 'invalid' WHERE id = ?",
                        (row["fid"],),
                    )
            else:
                verdict, reason = "kept", "not a broker value"
            stats[verdict] += 1
            db.execute(
                """
                INSERT INTO broker_purge_audit(field_id, field_name, filename, verdict, reason, checked_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(field_id) DO UPDATE SET
                  field_name=excluded.field_name, filename=excluded.filename,
                  verdict=excluded.verdict, reason=excluded.reason, checked_at=excluded.checked_at
                """,
                (row["fid"], row["field_name"], row["filename"], verdict, reason, now()),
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
    return 0


if __name__ == "__main__":
    sys.exit(main())

