#!/usr/bin/env python3
"""Face-embedding index for the headshot crops (DeepFace/ArcFace).

WHY
---
The corpus has ~175 unassigned headshot crops whose source documents carry no
reliable name+DOB and no unique identifier. The identity policy refuses
visual-similarity-only assignments, so these crops can never be placed by the
current pipeline. A face EMBEDDING matcher changes what is possible while
respecting the policy: embeddings are computed for every crop, crops whose
document is already attached to a profile form the profile's reference
embeddings, and unassigned crops get PROPOSALS (nearest profile + similarity
+ margin). The proposals are displayed in the evidence queue for a human to
confirm; the matcher itself never assigns anything.

MODEL
-----
serengil/deepface (MIT) with the ArcFace backend by default (512-d, MIT-licensed
weights, cosine-distance verification threshold 0.68) and Facenet512 as an
alternative. The detector is retinaface when TensorFlow is available, else the
ONNX YuNet detector via OpenCV (no TensorFlow needed).

OUTPUT
------
<headshotsRoot>/face_index.jsonl — one row per crop:
    {relPath, docId, identityId, verified, model, detector, faces, embedding}

Run (on the GX10, with the app's venv):
    python3 scripts/build_face_index.py \
        --headshots-root /home/flak3dd/ocrdocs/data/headshots
Incremental by default: crops already present in face_index.jsonl are skipped
unless --force is passed.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def pick_model() -> tuple[str, str]:
    """ArcFace + retinaface when TensorFlow is importable; SFace + yunet otherwise."""
    model, detector = "ArcFace", "retinaface"
    try:
        import tensorflow  # noqa: F401
    except Exception:
        model, detector = "SFace", "yunet"
    env_model, env_detector = os.environ.get("FACE_MODEL"), os.environ.get("FACE_DETECTOR")
    if env_model:
        model = env_model
    if env_detector:
        detector = env_detector
    return model, detector


def load_index(headshots_root: Path) -> list[dict]:
    rows: list[dict] = []
    index_file = headshots_root / "index.jsonl"
    if not index_file.is_file():
        return rows
    with index_file.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            doc_id = str(rec.get("docId") or "")
            identity_id = str(rec.get("identityId") or "")
            subdir = rec.get("subdir")
            for face in rec.get("headshots") or []:
                if not isinstance(face, dict):
                    continue
                crop = str(face.get("crop") or "")
                if not crop:
                    continue
                rel = face.get("relPath")
                rel_path = str(rel) if rel else f"{subdir or '_unassigned'}/{crop}".replace("\\", "/")
                rows.append(
                    {
                        "relPath": rel_path,
                        "docId": doc_id,
                        "identityId": identity_id or None,
                        "verified": bool(face.get("verified")),
                    }
                )
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--headshots-root", required=True)
    parser.add_argument("--force", action="store_true", help="re-embed crops already present in the index")
    parser.add_argument("--limit", type=int, default=0, help="process at most N new crops (0 = all)")
    args = parser.parse_args()
    headshots_root = Path(os.path.abspath(args.headshots_root))
    if not headshots_root.is_dir():
        raise SystemExit(f"headshots root not found: {headshots_root}")

    from deepface import DeepFace

    model, detector = pick_model()
    print(f"model={model} detector={detector}")

    out_file = headshots_root / "face_index.jsonl"
    done: set[str] = set()
    if out_file.is_file() and not args.force:
        with out_file.open(encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    done.add(str(json.loads(line).get("relPath")))
                except ValueError:
                    continue
    print(f"already indexed: {len(done)}")

    photos = load_index(headshots_root)
    todo = [p for p in photos if args.force or p["relPath"] not in done]
    if args.limit and args.limit > 0:
        todo = todo[: args.limit]
    print(f"crops to embed: {len(todo)}")

    stats = {"embedded": 0, "no_face": 0, "error": 0, "missing_file": 0}

    def emit(row: dict) -> None:
        out.write(json.dumps(row, ensure_ascii=False) + "\n")

    with out_file.open("a", encoding="utf-8") as out:
        for photo in todo:
            abs_path = headshots_root / photo["relPath"]
            if not abs_path.is_file():
                stats["missing_file"] += 1
                continue
            base = {
                "relPath": photo["relPath"],
                "docId": photo["docId"],
                "identityId": photo["identityId"],
                "verified": photo["verified"],
                "model": model,
                "detector": detector,
            }
            try:
                reps = DeepFace.represent(
                    img_path=str(abs_path),
                    model_name=model,
                    detector_backend=detector,
                    enforce_detection=False,
                    align=True,
                )
            except Exception as exc:  # noqa: BLE001 — one bad crop must not stop the sweep
                stats["error"] += 1
                emit({**base, "faces": 0, "error": str(exc)[:120]})
                continue
            if not reps:
                stats["no_face"] += 1
                emit({**base, "faces": 0})
                continue
            # Primary face = the largest detected area (the subject's face on a
            # multi-face page such as a marriage certificate).
            primary = max(reps, key=lambda r: r.get("facial_area", {}).get("w", 0) * r.get("facial_area", {}).get("h", 0))
            emit({**base, "faces": len(reps), "embedding": primary["embedding"]})
            stats["embedded"] += 1
            if stats["embedded"] % 25 == 0:
                print(f"  ...{stats['embedded']} embedded")
                out.flush()

    print(json.dumps(stats, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
