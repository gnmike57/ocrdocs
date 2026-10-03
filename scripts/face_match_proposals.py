#!/usr/bin/env python3
"""Face-match PROPOSALS for unassigned headshot crops (never assignments).

Reads the embedding index written by build_face_index.py, forms each profile's
reference embeddings from the crops whose document is already attached to that
profile, and for every UNASSIGNED crop emits the nearest profile with its
cosine similarity and the margin over the runner-up.

POLICY
------
The identity policy refuses visual-similarity-only assignments and requires
human confirmation. This script therefore only WRITES A PROPOSAL FILE consumed
by the evidence queue (`data/headshots/face_proposals.jsonl`); the app never
auto-assigns from it.

Row shape:
    {relPath, docId, suggestedIdentityId, similarity, runnerUpSimilarity,
     margin, meetsThreshold, model, generatedAt}

Thresholds are printed as a similarity histogram so the operator can see the
separation before trusting the proposals.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# Cosine-similarity floor for surfacing a proposal. DeepFace's ArcFace
# same-person verification uses cosine distance 0.68 (similarity 0.32); the
# identification floor here is stricter than bare verification, and the margin
# over the runner-up profile guards against ambiguous shapes.
SIM_FLOOR = 0.35
MARGIN_FLOOR = 0.05


def cosine(a: list[float], b: list[float]) -> float:
    num = sum(x * y for x, y in zip(a, b))
    da = math.sqrt(sum(x * x for x in a))
    db = math.sqrt(sum(y * y for y in b))
    if da == 0 or db == 0:
        return 0.0
    return num / (da * db)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--headshots-root", required=True)
    parser.add_argument("--sim-floor", type=float, default=SIM_FLOOR)
    parser.add_argument("--margin-floor", type=float, default=MARGIN_FLOOR)
    args = parser.parse_args()
    headshots_root = Path(os.path.abspath(args.headshots_root))
    index_file = headshots_root / "face_index.jsonl"
    if not index_file.is_file():
        raise SystemExit(f"face index not found: {index_file} (run build_face_index.py first)")

    rows: list[dict] = []
    with index_file.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    embedded = [r for r in rows if isinstance(r.get("embedding"), list) and r.get("faces", 0) > 0]
    if not embedded:
        raise SystemExit("no embeddings in the index")

    # Reference embeddings: assigned AND verified crops, keyed by the stored
    # identityId (the app resolves exact-bucket ids to live profiles).
    by_profile: dict[str, list[list[float]]] = defaultdict(list)
    for r in embedded:
        if r.get("identityId") and r.get("verified"):
            by_profile[str(r["identityId"])].append(r["embedding"])
    unassigned = [r for r in embedded if not r.get("identityId")]
    print(f"profiles with references: {len(by_profile)}; unassigned crops: {len(unassigned)}")

    # Rank by each profile's BEST single reference embedding (centroids blur
    # multi-face pages, and several profiles share the same certificate page,
    # so the runner-up must be the best DIFFERENT profile, not another
    # reference of the same one).
    proposals = []
    sims_for_histogram = []
    for row in unassigned:
        best_sim_by_profile: dict[str, float] = {}
        for pid, embs in by_profile.items():
            best_sim_by_profile[pid] = max(cosine(row["embedding"], e) for e in embs)
        ranked = sorted(best_sim_by_profile.items(), key=lambda kv: kv[1], reverse=True)
        best_pid, best_sim = ranked[0] if ranked else (None, -1.0)
        other = [(pid, sim) for pid, sim in ranked[1:] if pid != best_pid]
        runner_pid, runner_sim = other[0] if other else (None, -1.0)
        margin = best_sim - runner_sim if best_pid and runner_pid else 1.0
        sims_for_histogram.append(best_sim)
        tier = None
        if best_pid and best_sim >= 0.60 and margin >= 0.05:
            tier = "strong"
        elif best_pid and best_sim >= 0.45 and margin >= 0.03:
            tier = "suggested"
        elif best_pid and best_sim >= 0.45 and margin < 0.03:
            # The nearest two profiles share (a copy of) the same reference
            # photo: the crop is ambiguous between them and only a human can
            # pick — surface both rather than pretending one is right.
            tier = "ambiguous"
        proposals.append(
            {
                "relPath": row["relPath"],
                "docId": row["docId"],
                "suggestedIdentityId": best_pid,
                "runnerUpIdentityId": runner_pid,
                "similarity": round(best_sim, 4),
                "runnerUpSimilarity": round(runner_sim, 4),
                "margin": round(margin, 4),
                "tier": tier,
                "meetsThreshold": tier is not None,
                "model": row.get("model"),
                "generatedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            }
        )

    out_file = headshots_root / "face_proposals.jsonl"
    with out_file.open("w", encoding="utf-8") as out:
        for p in proposals:
            out.write(json.dumps(p, ensure_ascii=False) + "\n")

    buckets = defaultdict(int)
    for s in sims_for_histogram:
        if s >= 0.7:
            buckets["0.70+"] += 1
        elif s >= 0.6:
            buckets["0.60-0.69"] += 1
        elif s >= 0.5:
            buckets["0.50-0.59"] += 1
        elif s >= 0.4:
            buckets["0.40-0.49"] += 1
        elif s >= 0.35:
            buckets["0.35-0.39"] += 1
        else:
            buckets["<0.35"] += 1
    meeting = sum(1 for p in proposals if p["meetsThreshold"])
    strong = sum(1 for p in proposals if p["tier"] == "strong")
    ambiguous = sum(1 for p in proposals if p["tier"] == "ambiguous")
    print(f"proposals: {len(proposals)} -> {out_file}")
    print(f"strong (sim>=0.60, gap>=0.05): {strong}; suggested: {meeting - strong - ambiguous}; ambiguous: {ambiguous}")
    for k in sorted(buckets):
        print(f"  sim {k}: {buckets[k]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
