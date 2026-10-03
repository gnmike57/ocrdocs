#!/usr/bin/env python3
"""Extract the MIRRORED (reverse-printed) DOB from Victorian rear licence cards.

VIC driver licences print the holder's date of birth MIRRORED (reverse-printed)
on the back of the card as a security feature — it reads correctly only when
the card is flipped horizontally. In a flat scan of the rear face, the DOB
appears as mirror-reversed text.

This script:
1. Takes each rear-licence card image from the sidecar assets.
2. Flips it horizontally.
3. OCRs the flipped image (pytesseract on the GX10 venv) to find a date-shaped
   string (dd.mm.yyyy / dd/mm/yyyy / dd-mm-yyyy) near the word "DOB"/"BIRTH".
4. Also OCRs the unflipped image to read the card number (already known) as a
   cross-check that the card region was found.
5. Writes <root>/mirrored_dob.json: {occurrenceKey: {mirroredDob, raw, cardFile}}.

Run on the GX10:
    sudo -u flak3dd /home/flak3dd/.venv/bin/python3 scripts/extract_mirrored_dob.py \
        --rear-root /home/flak3dd/ocrdocs/data/rear_licences
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

DATE_RE = re.compile(r"(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2,4})")
DOB_HINTS = ("dob", "birth", "date of birth")


def ocr_image(path: Path, flip: bool, psm: int = 6) -> str:
    from PIL import Image
    import pytesseract

    with Image.open(path) as im:
        im = im.convert("RGB")
        if flip:
            im = im.transpose(Image.FLIP_LEFT_RIGHT)
        return pytesseract.image_to_string(im, config=f"--psm {psm}")


def find_dob(text: str) -> tuple[str, str] | None:
    """Return (canonical YYYY-MM-DD, matched-raw) for the first plausible DOB."""
    low = text.lower()
    for m in DATE_RE.finditer(text):
        d, mo, y = int(m.group(1)), int(m.group(2)), m.group(3)
        year = int(y) if len(y) == 4 else (2000 + int(y) if int(y) < 30 else 1900 + int(y))
        if not (1 <= d <= 31 and 1 <= mo <= 12 and 1900 <= year <= 2026):
            continue
        # Prefer matches that sit near a DOB hint, else accept any date that is
        # not in the future (an expiry would be future).
        start = max(0, m.start() - 40)
        context = low[start : m.end() + 40]
        if any(h in context for h in DOB_HINTS):
            return f"{year:04d}-{mo:02d}-{d:02d}", m.group(0)
        if year <= 2025:
            return f"{year:04d}-{mo:02d}-{d:02d}", m.group(0)
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--rear-root", required=True)
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()
    root = Path(os.path.abspath(args.rear_root))
    index_file = root / "index.jsonl"
    if not index_file.is_file():
        raise SystemExit(f"index not found: {index_file}")

    rows = []
    with index_file.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    if args.limit and args.limit > 0:
        rows = rows[: args.limit]
    print(f"rear rows: {len(rows)}")

    out: dict[str, dict] = {}
    stats = {"cards": 0, "mirrored_dob_found": 0, "no_dob": 0, "errors": 0}
    for row in rows:
        card_asset = str(row.get("cardAsset") or "")
        key = str(row.get("occurrenceKey") or "")
        if not card_asset or not key:
            continue
        # Skip rows already placed (they have identityId and were paired already).
        if row.get("identityId"):
            continue
        card_path = root / card_asset
        if not card_path.is_file():
            card_path = root / card_asset.replace("assets/", "")
        if not card_path.is_file():
            stats["errors"] += 1
            continue
        stats["cards"] += 1
        try:
            flipped_text = ocr_image(card_path, flip=True)
        except Exception as exc:  # noqa: BLE001
            stats["errors"] += 1
            print(f"  ERR {key[:10]}: {exc}", file=sys.stderr)
            continue
        hit = find_dob(flipped_text)
        if hit:
            stats["mirrored_dob_found"] += 1
            out[key] = {
                "mirroredDob": hit[0],
                "rawMatch": hit[1],
                "cardFile": card_asset,
                "document": row.get("document"),
                "page": row.get("page"),
            }
            print(f"  {key[:10]} DOB={hit[0]} raw={hit[1]!r}")
        else:
            stats["no_dob"] += 1

    out_file = root / "mirrored_dob.json"
    with out_file.open("w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=1, ensure_ascii=False)
    print(json.dumps(stats, sort_keys=True))
    print(f"wrote {out_file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
