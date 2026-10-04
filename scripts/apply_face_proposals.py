#!/usr/bin/env python3
"""Apply STRONG face-match proposals to the headshot indexes.

The face matcher emits proposals in three tiers (strong / suggested /
ambiguous). Only **strong** proposals — cosine similarity >= 0.60 with a
margin >= 0.05 over the best OTHER profile — are applied here, and each one is
an audited index edit, not a silent mutation:

* ``data/headshots/index.jsonl`` — the crop's row gains the profile id, which
  is exactly what the extractor writes for crops it attributed.
* ``data/headshots/face_index.jsonl`` — the same row's identityId is updated so
  the next proposal sweep sees the newly assigned crop as a REFERENCE for that
  profile (the convergence loop: apply -> re-propose -> apply ... until no new
  strong proposals appear).

Read-only dry run by default; ``--apply`` backs up both files first and records
every edit in ``data/headshots/face_applied.jsonl``.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--headshots-root", required=True)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--force", action="store_true",
                        help="re-apply proposals whose relPath is already in face_applied.jsonl (bypasses the idempotency guard)")
    args = parser.parse_args()
    root = Path(os.path.abspath(args.headshots_root))
    proposals_file = root / "face_proposals.jsonl"
    index_file = root / "index.jsonl"
    face_file = root / "face_index.jsonl"
    if not proposals_file.is_file() or not index_file.is_file():
        raise SystemExit("missing face_proposals.jsonl or index.jsonl")

    strong = []
    with proposals_file.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("tier") == "strong" and row.get("suggestedIdentityId"):
                strong.append(row)
    print(f"strong proposals: {len(strong)}")

    rel_lookup: dict[str, dict] = {}
    for line in index_file.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        subdir = rec.get("subdir")
        for face in rec.get("headshots") or []:
            crop = str(face.get("crop") or "")
            if not crop:
                continue
            rel = str(face.get("relPath") or f"{subdir or '_unassigned'}/{crop}").replace("\\", "/")
            rel_lookup[rel] = {"rec": rec, "face": face, "subdir": subdir or "_unassigned", "crop": crop}
    print(f"index rows: {len(rel_lookup)}")

    # Idempotency: face_applied.jsonl is the durable apply ledger -- a relPath
    # listed there has already landed, so re-running --apply must not re-write
    # the same rows or double-log them.
    already_applied: set[str] = set()
    ledger = root / "face_applied.jsonl"
    if not args.force and ledger.is_file():
        for line in ledger.read_text(encoding="utf-8").split("\n"):
            if not line.strip():
                continue
            try:
                already_applied.add(str(json.loads(line).get("relPath") or "").replace("\\", "/"))
            except ValueError:
                continue
    already_applied.discard("")

    applied = []
    skipped_applied = 0
    for row in strong:
        rel = str(row.get("relPath") or "").replace("\\", "/")
        if rel in already_applied:
            skipped_applied += 1
            continue
        entry = rel_lookup.get(rel)
        if not entry:
            print(f"  SKIP (not in index): {rel}")
            continue
        if entry["rec"].get("identityId"):
            continue  # already assigned
        applied.append(row)
        already_applied.add(rel)

    if skipped_applied:
        print(f"  skip (already applied): {skipped_applied}")

    print(f"to apply: {len(applied)}")
    if not applied:
        print("dry-run: nothing written" if not args.apply else "nothing to apply")
        return 0
    for row in applied:
        print(f"  {row['relPath']} -> {row['suggestedIdentityId'][:8]} sim={row['similarity']} margin={row['margin']}")
    if not args.apply:
        print("dry-run: nothing written")
        return 0
    stamp = now()
    shutil.copy2(index_file, index_file.with_name(index_file.name + ".bak-face-" + stamp.replace(":", "")))
    shutil.copy2(face_file, face_file.with_name(face_file.name + ".bak-face-" + stamp.replace(":", "")))
    applied_rel = {str(r["relPath"]).replace("\\", "/") for r in applied}
    suggestion_by_rel = {str(r["relPath"]).replace("\\", "/"): r["suggestedIdentityId"] for r in applied}
    # 1. index.jsonl: set identityId on affected parent rows.
    new_index_lines = []
    for line in index_file.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            new_index_lines.append(line)
            continue
        subdir = rec.get("subdir") or "_unassigned"
        touched = [
            f for f in rec.get("headshots") or []
            if str((f or {}).get("relPath") or f"{subdir}/{(f or {}).get('crop')}").replace("\\", "/") in applied_rel
        ]
        if touched:
            rels = {str((f or {}).get("relPath") or f"{subdir}/{(f or {}).get('crop')}").replace("\\", "/") for f in touched}
            rec["identityId"] = suggestion_by_rel[next(iter(rels))]
        new_index_lines.append(json.dumps(rec, ensure_ascii=False))
    index_file.write_text("\n".join(new_index_lines) + "\n", encoding="utf-8")
    # 2. face_index.jsonl: same update for the convergence loop.
    new_face_lines = []
    for line in face_file.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            new_face_lines.append(line)
            continue
        rel = str(rec.get("relPath") or "").replace("\\", "/")
        if rel in applied_rel:
            rec["identityId"] = suggestion_by_rel[rel]
        new_face_lines.append(json.dumps(rec, ensure_ascii=False))
    face_file.write_text("\n".join(new_face_lines) + "\n", encoding="utf-8")
    # 3. audit log.
    with (root / "face_applied.jsonl").open("a", encoding="utf-8") as out:
        for r in applied:
            out.write(
                json.dumps(
                    {k: r[k] for k in ("relPath", "docId", "suggestedIdentityId", "similarity", "margin") if k in r}
                    | {"appliedAt": stamp},
                    ensure_ascii=False,
                )
                + "\n"
            )
    print(f"applied {len(applied)}; backups stamped {stamp}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
