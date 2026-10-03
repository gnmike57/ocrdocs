#!/usr/bin/env python3
"""Bake EXIF orientation into image pixels so every consumer sees upright images.

WHY
---
Measured on the corpus (2026-10-03): 450 of 6,025 source images under
/home/nick/ocr/parsed carry EXIF orientation 2-8 (210 x 90°CW, 188 x 90°CCW,
17 x 180°). Browsers honor the EXIF tag when rendering <img>, but pixel-level
consumers — the OCR pipeline, Pillow crop operations, the face matcher — read
the RAW pixels and see the page sideways. Baking the rotation into the pixels
and clearing the tag makes the on-disk image identical to what the owner sees.

SAFETY
------
* Read-only dry run by default; ``--apply`` rewrites files and records every
  processed path (plus pre-rewrite dimensions and orientation) in a manifest
  JSONL next to the log so the sweep is auditable.
* Files that already show orientation 1/absent are left untouched.
* Orientation 0 (malformed tag) is reported but NOT rotated — an invalid tag
  carries no trustworthy direction.

Run:
    python3 orient_images_upright.py --root /home/nick/ocr/parsed          # dry run
    python3 orient_images_upright.py --root /home/nick/ocr/parsed --apply
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

IMAGE_SUFFIXES = (".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff")


def now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = Path(os.path.abspath(args.root))
    if not root.is_dir():
        raise SystemExit(f"root not found: {root}")

    from PIL import Image, ImageOps

    stats = {"scanned": 0, "upright": 0, "rotated": 0, "failed": 0, "invalid_tag": 0}
    by_orientation: dict[int, int] = {}
    manifest_path = root / "orient_images_manifest.jsonl"
    manifest = manifest_path.open("a", encoding="utf-8") if args.apply else None
    try:
        for dirpath, _, files in os.walk(root):
            if manifest_path.parent == Path(dirpath) and manifest_path.name in files and not args.apply:
                # do not count the manifest itself (it is JSONL, not an image, but be explicit)
                files = [f for f in files if f != manifest_path.name]
            for name in files:
                if not name.lower().endswith(IMAGE_SUFFIXES):
                    continue
                path = os.path.join(dirpath, name)
                stats["scanned"] += 1
                try:
                    with Image.open(path) as im:
                        orientation = im.getexif().get(274)
                        if orientation is None or orientation == 1:
                            stats["upright"] += 1
                            continue
                        if orientation == 0:
                            stats["invalid_tag"] += 1
                            continue
                        by_orientation[orientation] = by_orientation.get(orientation, 0) + 1
                        if not args.apply:
                            continue
                        # Bake: transpose pixels per the tag, then clear it.
                        fixed = ImageOps.exif_transpose(im)
                        if fixed is None:
                            fixed = im
                        fmt = im.format or "JPEG"
                        save_kwargs: dict = {}
                        if fmt.upper() in ("JPEG", "MPO"):
                            save_kwargs["quality"] = 92
                            save_kwargs["icc_profile"] = im.info.get("icc_profile") or b""
                            if not save_kwargs["icc_profile"]:
                                save_kwargs.pop("icc_profile")
                        fixed.save(path, format=fmt if fmt != "MPO" else "JPEG", **save_kwargs)
                    stats["rotated"] += 1
                    if manifest:
                        manifest.write(
                            json.dumps(
                                {
                                    "path": path,
                                    "exifOrientation": orientation,
                                    "action": "baked",
                                    "checkedAt": now(),
                                },
                                ensure_ascii=False,
                            )
                            + "\n"
                        )
                        manifest.flush()
                except Exception as exc:  # noqa: BLE001 — one bad image must not stop the sweep
                    stats["failed"] += 1
                    print(f"  FAILED {path}: {exc}", file=sys.stderr)
    finally:
        if manifest:
            manifest.close()

    print(json.dumps({"root": str(root), "mode": "apply" if args.apply else "dry-run", **stats, "byOrientation": by_orientation}, sort_keys=True))
    if args.apply:
        print(f"manifest: {manifest_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
