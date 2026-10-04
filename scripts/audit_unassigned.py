#!/usr/bin/env python3
"""Audit all unassigned docs: junk vs correlatable identities."""
import argparse
import json
import os
import sqlite3
from pathlib import Path

_ap = argparse.ArgumentParser(description="Audit all unassigned docs: junk vs correlatable identities.")
_ap.add_argument("--db", default=os.environ.get("OCRDOCS_DB_PATH", "/home/flak3dd/ocrdocs/data/app.db"),
                 help="app database (default: $OCRDOCS_DB_PATH)")
_ap.add_argument("--data-root", default=os.environ.get("OCRDOCS_DATA_ROOT", ""),
                 help="data dir containing headshots/ and rear_licences/ (default: dir of --db)")
_args = _ap.parse_args()
DB = _args.db
_data_root = Path(_args.data_root) if _args.data_root else Path(DB).resolve().parent
HEADSHOTS = _data_root / "headshots"
REARS = _data_root / "rear_licences"

if not Path(DB).is_file():
    raise SystemExit(f"app database not found: {DB} (pass --db or set $OCRDOCS_DB_PATH)")

def norm(s): return (s or "").strip().lower()
def nname(s): return "".join(c for c in (s or "").lower() if c.isalpha())

def jlines(path):
    if not path.exists():
        print(f"NOT FOUND: {path}")
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]

db = sqlite3.connect(DB, timeout=120)
db.row_factory = sqlite3.Row

print("=" * 70)
print("COMPREHENSIVE UNASSIGNED AUDIT")
print("=" * 70)

# 1. DB overview
total = db.execute("SELECT COUNT(*) c FROM documents").fetchone()["c"]
ext = db.execute("SELECT COUNT(*) c FROM documents WHERE status='extracted'").fetchone()["c"]
fail = db.execute("SELECT COUNT(*) c FROM documents WHERE status='failed'").fetchone()["c"]
print(f"\nDB docs: {total} | extracted: {ext} | failed: {fail}")

# 2. Identity index sample + stats
ids = jlines(HEADSHOTS / "index.jsonl")
print(f"\nIdentity index rows: {len(ids)}")
if ids:
    print(f"Identity sample keys: {list(ids[0].keys())[:15]}")
    print(f"Sample: docId={ids[0].get('docId','?')} identityId={ids[0].get('identityId','?')} fullName={ids[0].get('full_name','?')}")
    # count docs with identityId
    with_id = sum(1 for r in ids if r.get("identityId"))
    print(f"Rows with identityId: {with_id}")
    # unique identity ids
    uniq_ids = set(r.get("identityId","") for r in ids if r.get("identityId"))
    print(f"Unique identityIds: {len(uniq_ids)}")

# 3. Face index — stats only (embedding is large)
face_recs = jlines(HEADSHOTS / "face_index.jsonl")
print(f"\nFace index entries: {len(face_recs)}")
if face_recs:
    # keys
    print(f"Face sample keys: {list(face_recs[0].keys())[:15]}")
    a = sum(1 for r in face_recs if r.get("identityId"))
    r = sum(1 for r in face_recs if r.get("revoked"))
    print(f"  assigned: {a} | revoked: {r} | unassigned: {len(face_recs)-a-r}")

# 4. Face proposals
props = jlines(HEADSHOTS / "face_proposals.jsonl")
print(f"\nFace proposals: {len(props)}")
if props:
    print(f"Proposal keys: {list(props[0].keys())}")
    strong = [r for r in props if r.get("tier") == "strong"]
    suggested = [r for r in props if r.get("tier") == "suggested"]
    print(f"  strong: {len(strong)} | suggested: {len(suggested)}")
    print("  Strong unassigned detail:")
    for r_ in strong:
        print(f"    crop={r_.get('crop_id','?')[:20]} -> {r_.get('profile_display_name','?')} sim={r_.get('best_similarity',0):.3f}")

# 5. Rear licences
rear_recs = jlines(REARS / "index.jsonl")
print(f"\nRear index rows: {len(rear_recs)}")
if rear_recs:
    print(f"Rear sample keys: {list(rear_recs[0].keys())[:15]}")
    assigned_r = sum(1 for r in rear_recs if r.get("identityId"))
    print(f"  assigned: {assigned_r} | unassigned: {len(rear_recs)-assigned_r}")
    printed = 0
    for r in rear_recs:
        if not r.get("identityId") and printed < 15:
            print(f"    UNASSIGNED key={r.get('recordKey',r.get('key','?'))[:15]}")
            printed += 1

# 6. Mirrored DOB
mirrored_file = REARS / "mirrored_dob.json"
if mirrored_file.exists():
    mirrored = json.loads(str(mirrored_file.read_text()))
    print(f"\nMirrored DOBs: {len(mirrored)}")
    for key, data in mirrored.items():
        print(f"  rear={key[:10]} dob={data.get('mirroredDob','?')} doc={data.get('document','')[:40]}")

# 7. Junk docs from DB
print("\n=== JUNK / LOW-CONTENT DOCS (potential removal) ===")
portrait_docs = set(r["document_id"] for r in db.execute("SELECT DISTINCT document_id FROM portraits").fetchall())
face_doc_ids = set(r.get("docId","") for r in face_recs if r.get("docId"))
rear_doc_ids = set(r.get("docId","") for r in rear_recs if r.get("docId"))
identity_doc_ids = set(r.get("docId","") for r in ids if r.get("docId"))

# Docs with zero linked content
no_content = db.execute("""
    SELECT d.id, d.filename, d.status FROM documents d
    WHERE d.status = 'extracted' AND d.id NOT IN (
        SELECT DISTINCT document_id FROM portraits
    ) LIMIT 100
""").fetchall()
# Count total no-content
no_content_total = db.execute("""
    SELECT COUNT(*) c FROM documents WHERE status='extracted' AND id NOT IN (
        SELECT DISTINCT document_id FROM portraits
    )
""").fetchone()["c"]
print(f"Extracted docs with NO portrait/face/rear: {no_content_total}")

# Field-validated docs
v_counts = db.execute("SELECT validation_status, COUNT(*) c FROM fields GROUP BY validation_status").fetchall()
print("\nField validation status:")
for r in v_counts:
    print(f"  {r['validation_status']}: {r['c']}")

# Broker residual
print("\n=== BROKER RESIDUALS ===")
for marker in ["zhongjie", "relax", "faststrike"]:
    cnt = db.execute("SELECT COUNT(*) c FROM fields WHERE LOWER(field_value) LIKE ?", (f"%{marker}%",)).fetchone()["c"]
    print(f"  '%{marker}%': {cnt} fields")

db.close()
print("\n=== AUDIT COMPLETE ===")
