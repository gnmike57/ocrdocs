#!/usr/bin/env python3
"""Cross-layer consistency check for identityIds in the headshots JSONL files.

The app's identityId is derived live from the app DB (identityService.ts:
family|given|canonical dob, sha256[:16]); the headshot layer stores COPY-ONCE
identityIds in data/headshots/index.jsonl, face_index.jsonl, face_applied.jsonl
and face_proposals.jsonl. When the two drift, a face gets filed under an id the
app cannot show (the prior audit's identity-mismatch class).

This script recomputes every document's identityId straight from the app DB
(load_app_state in build_headshots_index.py, which mirrors the TS algorithm)
and cross-checks each stored layer against it. Exits 0 when consistent,
1 with a report otherwise.

Run:  python scripts/identity_id_consistency.py [--db path] [--headshots dir]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "scripts"))

from build_headshots_index import load_app_state  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def jlines(path: Path) -> list:
    if not path.exists():
        return []
    rows = []
    for i, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            print(f"MALFORMED JSON {path.name}:{i}", file=sys.stderr)
            raise SystemExit(2)
    return rows


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Verify stored headshot-layer identityIds against the app's own recompute.")
    ap.add_argument("--db", default=os.environ.get("OCRDOCS_DB_PATH", str(REPO / "data" / "app.db")),
                    help="app database (default: $OCRDOCS_DB_PATH or repo data/app.db)")
    ap.add_argument("--headshots", default=os.environ.get("OCRDOCS_HEADSHOTS_ROOT", str(REPO / "data" / "headshots")),
                    help="headshots root with the JSONL sidecars (default: $OCRDOCS_HEADSHOTS_ROOT or repo data/headshots)")
    args = ap.parse_args(argv)

    if not Path(args.db).is_file():
        print(f"APP DB NOT FOUND: {args.db}", file=sys.stderr)
        return 2

    root = Path(args.headshots)
    _path_to_doc, doc_identity = load_app_state(args.db)
    valid_ids = set(doc_identity.values())

    errors = 0
    warnings = 0

    def report(level: str, msg: str):
        nonlocal errors, warnings
        if level == "error":
            errors += 1
            print(f"ERROR   {msg}")
        else:
            warnings += 1
            print(f"WARNING {msg}")

    # ---- index.jsonl: stored identityId must equal the app's own recompute ----
    index_rows = jlines(root / "index.jsonl")
    rel_to_doc = {}
    matched = 0
    for row in index_rows:
        doc_id = row.get("docId", "")
        stored = row.get("identityId") or ""
        for h in row.get("headshots") or []:
            rel = h.get("relPath") or h.get("crop") or ""
            if rel and doc_id:
                rel_to_doc[rel] = doc_id
        if not doc_id:
            report("error", f"index.jsonl row missing docId: {json.dumps(row)[:120]}")
            continue
        expected = doc_identity.get(doc_id, "")
        if stored == expected:
            if stored:
                matched += 1
            continue
        report("error", f"index.jsonl docId={doc_id}: stored identityId={stored or '(none)'} != app recompute {expected or '(unassigned)'}")
    print(f"index.jsonl: {len(index_rows)} rows, {matched} assigned ids match the app recompute")

    # ---- face_index.jsonl: assigned, non-revoked rows must match the app ----
    face_rows = jlines(root / "face_index.jsonl")
    seen_rels = {}
    face_checked = 0
    for row in face_rows:
        rel = row.get("relPath", "")
        if rel:
            seen_rels[rel] = seen_rels.get(rel, 0) + 1
        if row.get("revoked"):
            continue
        stored = row.get("identityId") or ""
        if not stored:
            continue  # unassigned rows carry no identity claim to verify
        doc_id = row.get("docId") or rel_to_doc.get(rel, "")
        if not doc_id:
            report("warning", f"face_index relPath={rel[:60]}: no docId in row or index; cannot verify identityId {stored}")
            continue
        expected = doc_identity.get(doc_id, "")
        if stored != expected:
            report("error", f"face_index relPath={rel[:60]}: stored identityId={stored} != app recompute {expected or '(unassigned)'}")
            continue
        face_checked += 1
    for rel, n in seen_rels.items():
        if n > 1:
            report("error", f"face_index relPath={rel[:60]} appears {n} times (relPath must be unique)")
    print(f"face_index.jsonl: {len(face_rows)} rows, {face_checked} assigned ids verified")

    # ---- face_applied.jsonl: the apply ledger is the idempotency record ----
    applied_rows = jlines(root / "face_applied.jsonl")
    counts = Counter(r.get("relPath", "") for r in applied_rows)
    counts.pop("", None)
    for rel, n in counts.items():
        if n > 1:
            report("error", f"face_applied relPath={rel[:60]} applied {n} times -- apply ledger is not idempotent")
    dangling = sum(1 for rel in counts if rel not in seen_rels)
    if dangling:
        report("warning", f"face_applied has {dangling} relPath(s) not present in face_index.jsonl (stale crops?)")
    print(f"face_applied.jsonl: {len(applied_rows)} entries, {len(counts)} unique relPaths")

    # ---- face_proposals.jsonl: suggestions must resolve to live identities ----
    proposals = jlines(root / "face_proposals.jsonl")
    ok = 0
    for p in proposals:
        sid = p.get("suggestedIdentityId") or ""
        rel = str(p.get("relPath", ""))[:60]
        if not sid:
            report("error", f"face_proposals relPath={rel}: missing suggestedIdentityId")
            continue
        if sid not in valid_ids:
            report("error", f"face_proposals relPath={rel}: suggestedIdentityId {sid} does not exist in the app identity set")
            continue
        ok += 1
    print(f"face_proposals.jsonl: {len(proposals)} proposals, {ok} resolve to live identities")

    print(f"\n{'CONSISTENT' if errors == 0 else 'INCONSISTENT'}: {errors} error(s), {warnings} warning(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
