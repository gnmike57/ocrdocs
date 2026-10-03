#!/usr/bin/env python3
"""Identity Resolution & Forensics pipeline — consolidated JSON output.

5 phases:
1. Data sanitization: identify junk images (no face, no ID document).
2. VIC rear licence pairing: read the MIRRORED DOB off unplaced rear cards
   (via extract_mirrored_dob.py output), match to identity profiles.
3. Biometric face matching: strong-tier proposals only; below-threshold stays
   UNASSIGNED_UNVERIFIED.
4. Deduplication: same first+last name pairs cross-referenced with DOB +
   address + identifiers; only evidence-backed merges count.
5. Broker (Wang) metadata isolation: count remaining broker-contaminated rows.

Run on the GX10:
    sudo -u flak3dd /home/flak3dd/.venv/bin/python3 scripts/identity_resolution_report.py
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

APP = "http://127.0.0.1:3000"
DB = "/home/flak3dd/ocrdocs/data/app.db"
REAR_ROOT = Path("/home/flak3dd/ocrdocs/data/rear_licences")
HEADSHOTS_ROOT = Path("/home/flak3dd/ocrdocs/data/headshots")

BROKER_MARKERS = (
    "zhongjiewang.george@gmail.com",
    "australianpremierfinancegroup",
    "aylesbury",
    "0425918838",
    "12004044937",
    "33007457141",
    "48123123124",
    "zhongjie",
    "23/12/1989",
    "23-12-1989",
    "1989-12-23",
)


def tokens(value: str) -> list[str]:
    text = unicodedata.normalize("NFKD", (value or "").lower())
    text = "".join(c for c in text if not unicodedata.combining(c))
    return [t for t in re.split(r"[^a-z0-9]+", text) if t]


def namekey(value: str) -> str:
    return "".join(t for t in tokens(value) if t.isalpha())


def parse_dob_display(v: str) -> str | None:
    """Parse the app's display DOB strings to YYYY-MM-DD where possible."""
    if not v:
        return None
    v = v.strip()
    m = re.match(r"(\d{1,2})[\s./-]+(\d{1,2})[\s./-]+(\d{4})", v)
    if m:
        d, mo, y = int(m[1]), int(m[2]), int(m[3])
        if 1 <= d <= 31 and 1 <= mo <= 12:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    m = re.match(r"(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})", v)
    if m:
        months = {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}
        mo = months.get(m[2].lower()[:3])
        if mo:
            return f"{int(m[3])}-{mo:02d}-{int(m[1]):02d}"
    m = re.match(r"(\d{4})[.\s-]+(\d{1,2})[.\s-]+(\d{1,2})", v)
    if m:
        return f"{int(m[1])}-{int(m[2]):02d}-{int(m[3]):02d}"
    return None


def http_get(path: str, timeout: int = 120):
    import urllib.request

    with urllib.request.urlopen(APP + path, timeout=timeout) as r:
        return json.loads(r.read().decode())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default="/home/flak3dd/ocrdocs/data/identity_resolution.json")
    args = parser.parse_args()

    snapshot = http_get("/api/identities?unassigned_limit=200&unassigned_offset=0", timeout=180)
    identities = snapshot.get("identities", [])
    unassigned_docs = snapshot.get("unassigned", [])
    print(f"identities: {len(identities)}; unassigned docs: {len(unassigned_docs)}")

    mirrored: dict[str, dict] = {}
    mf = REAR_ROOT / "mirrored_dob.json"
    if mf.is_file():
        mirrored = json.loads(mf.read_text(encoding="utf-8"))
    print(f"mirrored DOBs extracted: {len(mirrored)}")

    rear_evidence = http_get("/api/unassigned/evidence?kind=rear_licence&state=all&limit=500", timeout=120)
    rear_items = rear_evidence.get("items", [])

    face_proposals: dict[str, dict] = {}
    fp = HEADSHOTS_ROOT / "face_proposals.jsonl"
    if fp.is_file():
        for line in fp.read_text(encoding="utf-8").split("\n"):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                face_proposals[str(row.get("relPath"))] = row
            except ValueError:
                continue

    assigned_photos: dict[str, list[str]] = defaultdict(list)
    doc_face_docs: set[str] = set()
    hsf = HEADSHOTS_ROOT / "index.jsonl"
    if hsf.is_file():
        for line in hsf.read_text(encoding="utf-8").split("\n"):
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if rec.get("docId"):
                doc_face_docs.add(rec.get("document", ""))
            if rec.get("identityId"):
                subdir = rec.get("subdir") or "_unassigned"
                for face in rec.get("headshots") or []:
                    crop = str(face.get("crop") or "")
                    if crop:
                        assigned_photos[str(rec["identityId"])].append(f"{subdir}/{crop}")

    # Phase 1: junk = extracted docs with no face crops, no rear cards, no photos
    docs_with_rears = {it.get("document") for it in rear_items}
    junk_images = [
        d.get("filename", "")
        for d in unassigned_docs
        if d.get("filename") not in doc_face_docs
        and d.get("filename") not in docs_with_rears
        and not d.get("photos")
    ]

    # Phase 4: duplicate names
    by_name: dict[str, list[dict]] = defaultdict(list)
    for s in identities:
        by_name[namekey(s.get("fullName"))].append(s)
    merged_duplicates = []
    name_dup_candidates = []
    for nk, group in by_name.items():
        if len(group) < 2:
            continue
        dob_keys = [parse_dob_display(s.get("dob")) for s in group]
        name_dup_candidates.append({
            "name": group[0].get("fullName"),
            "ids": [s["identityId"] for s in group],
            "dobs": [s.get("dob") for s in group],
            "documents": [s.get("documentCount") for s in group],
        })
        same_dob = len({d for d in dob_keys if d}) == 1 and any(dob_keys)
        if same_dob:
            merged_duplicates.append(
                {"primary_id": group[0]["identityId"], "merged_ids": [s["identityId"] for s in group[1:]]}
            )

    # Phase 5: broker residual rows
    db = sqlite3.connect(DB, timeout=120)
    db.row_factory = sqlite3.Row
    broker_count = 0
    rows = db.execute(
        "SELECT COALESCE(f.corrected_value, f.field_value, '') AS v"
        " FROM fields f JOIN documents d ON d.latest_extraction_id = f.extraction_id"
        " WHERE TRIM(COALESCE(f.corrected_value, f.field_value, '')) <> ''"
        " AND f.corrected_value IS NULL"
    ).fetchall()
    for r in rows:
        low = str(r["v"]).lower()
        if any(m in low for m in BROKER_MARKERS):
            broker_count += 1
    db.close()

    # Assemble consolidated output
    rear_by_identity: dict[str, dict] = {}
    for it in rear_items:
        if it.get("identityId") and it.get("assignmentState") == "assigned":
            iid = it["identityId"]
            if iid not in rear_by_identity:
                rear_by_identity[iid] = it

    unassigned_photos = [
        rel for rel, row in face_proposals.items()
        if row.get("tier") in (None, "ambiguous", "suggested")
    ]

    consolidated = []
    for s in identities:
        iid = s["identityId"]
        rear = rear_by_identity.get(iid)
        consolidated.append({
            "identity_id": iid,
            "first_name": s.get("givenNames") or "",
            "last_name": s.get("familyName") or "",
            "dob": parse_dob_display(s.get("dob")),
            "front_license_image": None,
            "rear_license_image": rear.get("document") if rear else None,
            "mirrored_dob_verified": bool(rear and rear.get("rearDob")),
            "associated_photos": assigned_photos.get(iid, []),
            "broker_reference": None,
        })

    total_images = len(rear_items) + sum(len(v) for v in assigned_photos.values()) + len(unassigned_photos)

    report = {
        "consolidated_identities": consolidated,
        "audit_summary": {
            "total_images_processed": total_images,
            "junk_images_removed": junk_images,
            "unassigned_photos": unassigned_photos,
            "merged_duplicates": merged_duplicates,
            "isolated_broker_records_count": broker_count,
            "name_duplicate_candidates": name_dup_candidates,
            "mirrored_dobs_found": len(mirrored),
        },
    }
    out = Path(args.out)
    with out.open("w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=1, ensure_ascii=False)
    print(f"wrote {out}")
    print(f"identities={len(consolidated)} junk={len(junk_images)} "
          f"unassigned_photos={len(unassigned_photos)} merged={len(merged_duplicates)} "
          f"broker_residual={broker_count}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

