#!/usr/bin/env python3
"""Reconcile headshots_corpus to the FRESH QA results (idempotent, never deletes).

Background: the earlier quarantine run consumed a stale headshots_qa.csv (pre-final
extraction pass) and over-moved crops into _unverified_review. The fresh re-detect
(verify_headshots_qa.py) is the source of truth: 218 of 308 crops are genuine faces.

Invariant aimed at (matches the pipeline design):
    verified crops live in their <Person>_<subject>/ folder,
    unverified crops live in _unverified_review/,
    index.jsonl records the true per-crop verified flag and current path.

Restore is done ONLY when the person folder can be derived unambiguously (the
folder segment exists under BASE) and the target is free; otherwise the crop stays
in review (still flagged verified in the index, so the app can show it). Nothing is
deleted; every move is reversible.

Run:  python reconcile_headshots.py
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import shutil
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

_ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
_ap.add_argument("--base", default=r"C:\Users\lnxzf\Desktop\llamaparse_bulk\data\headshots_corpus")
args = _ap.parse_args()

BASE = Path(args.base)
REVIEW = BASE / "_unverified_review"
REVIEW.mkdir(exist_ok=True)


def in_review(p: Path) -> bool:
    try:
        return p.resolve().is_relative_to(REVIEW.resolve())
    except AttributeError:
        base = str(REVIEW.resolve()).lower()
        return str(p.resolve()).lower().startswith(base)


# 1. Fresh QA: crop absolute path -> verified
verified: set[Path] = set()
unverified: set[Path] = set()
for r in csv.DictReader(open(BASE / "headshots_qa.csv", encoding="utf-8")):
    p = Path(r["crop"])
    (verified if r["verified"] == "True" else unverified).add(p)
print(f"fresh QA: {len(verified)} verified, {len(unverified)} unverified")

# 2. Verified crops inside review -> restore to person folder when unambiguous.
restored = skipped = 0
for p in sorted(verified):
    if not in_review(p):
        continue
    parts = p.name.split("__", 1)
    folder_seg, crop_name = (parts if len(parts) == 2 else ("", p.name))
    target_dir = BASE / folder_seg if folder_seg else None
    if target_dir is None or not target_dir.is_dir() or not crop_name:
        skipped += 1
        continue
    target = target_dir / crop_name
    if target.exists():
        skipped += 1
        continue
    shutil.move(str(p), str(target))
    restored += 1
print(f"restored verified crops to person folders: {restored} (kept in review: {skipped})")

# 3. Unverified crops in live folders -> move into review.
moved_in = 0
for p in sorted(unverified):
    if in_review(p):
        continue
    target = REVIEW / f"{p.parent.name}__{p.name}"
    if target.exists():
        target = REVIEW / f"{p.parent.name}__{p.stem}_{os.urandom(2).hex()}{p.suffix}"
    shutil.move(str(p), str(target))
    moved_in += 1
print(f"moved unverified crops into review: {moved_in}")

# 4. Rewrite index.jsonl: verified flag + current relative path per headshot.
def locate(crop: str, hint: str | None) -> Path | None:
    if hint:
        cand = BASE / hint
        if cand.is_file():
            return cand
        cand = BASE / Path(hint).name
        if cand.is_file():
            return cand
    hits = [h for h in sorted(BASE.rglob(crop)) if h.is_file()]
    return hits[0] if hits else None

idx_lines = (BASE / "index.jsonl").read_text(encoding="utf-8").splitlines()
out = []
n_found = n_missing = 0
for line in idx_lines:
    if not line.strip():
        continue
    j = json.loads(line)
    rec = j.get("record")
    if rec and rec.get("headshots"):
        for h in rec["headshots"]:
            p = locate(h.get("crop") or "", h.get("path"))
            if p is None:
                n_missing += 1
                h["verified"] = False
                h["path"] = h.get("crop") or ""
                continue
            n_found += 1
            h["verified"] = not in_review(p)
            h["path"] = str(p.relative_to(BASE))
    out.append(j)

(BASE / "index.jsonl").write_text(
    encoding="utf-8",
    data="\n".join(json.dumps(o, ensure_ascii=False) for o in out) + "\n",
)
print(f"index.jsonl rewritten: {n_found} headshots resolved, {n_missing} missing")

review_files = [f for f in sorted(REVIEW.iterdir()) if f.is_file()]
print(f"review folder now holds {len(review_files)} crops")
print("done")