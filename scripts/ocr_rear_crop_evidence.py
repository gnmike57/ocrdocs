#!/usr/bin/env python3
"""OCR the rear-licence card crops with Tesseract and backfill conservative
per-card evidence into the sidecar index.

The VLM evidence schema in `llamaparse_bulk/extract_rear_licences.py` is the
primary producer of `extractedFields` (expiryFull, expiryMonth/Year, licence
number, card number, names). This script is the local fallback for rows that
were scanned before that schema existed and where no local vision model is
available.

Measured on the 72 live rows (2026-12-21), only the labelled card number is
reliable enough to store:
  * month/year (`MM-YY`) standalone OCR candidates: 13 rows produced a single
    candidate, but 0 of 13 matched the assigned profile's front expiry
    month/year across raw / upscaled / OSD-rotated / region-cropped passes —
    NOT stored (a guessed expiry could mislink a rear).
  * labelled card number: 14 rows produced a single candidate across four
    OCR passes, 10 of them with the SAME token agreed by >=2 passes; those
    are stored here as `cardNumber` (still unverified evidence, never
    overwriting an existing key). The pass now auto-orients on all four
    rotations when OSD returns no angle and adds a focused, upscaled TOP-RIGHT
    crop (where Victorian cards print "CARD NO.") plus OCR-misread label
    normalisation ("CARDN0" -> "CARD NO").

Acceptance rule (conservative):
  1. collect label matches across source groups (raw psm 11/6, upscaled
     pre-orientation psm 11/6, oriented full-card psm 6/11, and the upscaled
     top-right crop psm 6/11);
  2. the union of distinct tokens must have size 1;
  3. that single token must appear in >= 2 source groups;
  4. the token must pass the card-number format check (6-16 alphanumerics,
     at least one digit, not date-shaped).

Only missing evidence keys are added; existing `expiryFull` etc. are
preserved. Dry-run by default; `--apply` writes a backup then the index
atomically. Prints aggregate counts only — never values, names or ids.

Requires: Pillow + tesseract (both present on the GX10 image).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backfill_licence_card import is_format_valid  # noqa: E402

CARD_LINE = re.compile(
    r"(?:card\s*(?:no|number|#)|licen[cs]e\s*card(?:\s*(?:no|number|#))?)"
    r"[^A-Za-z0-9]{0,8}(?!(?:NUMBER|NUM|CARD|NO)\b)([A-Za-z0-9]{6,16})\b",
    re.I,
)
ROTATE_RE = re.compile(r"Rotate:\s*(\d+)")
ORIENT_KEYWORDS = (
    "LICENCE", "CARD", "DRIVING", "CONDITIONS", "EXPIRY", "VICTORIA",
    "VICROADS", "DRIVER", "VALID", "DATE", "BIRTH", "ADDRESS", "STATE",
)


def normalise_card_text(text: str) -> str:
    """Collapse common OCR misreads around the CARD NO. label."""
    out = (text or "").upper()
    out = re.sub(r"CARD\s*N[0O]\b", "CARD NO", out)
    return out


def _text_score(text: str) -> int:
    if not text:
        return 0
    upper = text.upper()
    return sum(1 for ch in text if ch.isalnum()) + 30 * sum(
        1 for word in ORIENT_KEYWORDS if word in upper
    )


def _card_label_tokens(text: str) -> set[str]:
    return {m.group(1).upper() for m in CARD_LINE.finditer(normalise_card_text(text))}


def _ocr(path: Path, psm: str, timeout: int = 40) -> str:
    try:
        out = subprocess.run(
            ["tesseract", str(path), "stdout", "--psm", psm],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return out.stdout or ""
    except Exception:
        return ""


def _preprocess(card: Path, tmp: Path, stem: str) -> tuple[Path, Path] | None:
    """Return (unrotated_upscaled_png, rotated_upscaled_png); both grayscale."""
    try:
        img = Image.open(card)
        img = ImageOps.exif_transpose(img).convert("L")
        w, h = img.size
        target_h = 1400
        if h < target_h:
            scale = target_h / h
            img = img.resize((max(1, int(w * scale)), target_h), Image.LANCZOS)
        img = ImageOps.autocontrast(img)
        pre = tmp / f"{stem}_pre.png"
        img.save(pre)
    except Exception:
        return None
    # Orientation: first try tesseract OSD; many phone photos return no angle,
    # so fall back to scoring all four rotations for upright licence keywords.
    angle = 0
    try:
        out = subprocess.run(
            ["tesseract", str(pre), "stdout", "--psm", "0"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        m = ROTATE_RE.search(out.stdout or "")
        if m:
            angle = int(m.group(1)) % 360
    except Exception:
        angle = 0
    if angle not in (90, 180, 270):
        # Score a downscaled copy of all four rotations for upright keywords.
        try:
            small = img.copy()
            small.thumbnail((900, 900))
            scores: dict[int, int] = {}
            for candidate in (0, 90, 180, 270):
                rotated = small.rotate(-candidate, expand=True) if candidate else small
                probe = tmp / f"{stem}_probe_{candidate}.png"
                rotated.save(probe)
                scores[candidate] = _text_score(_ocr(probe, "6"))
                try:
                    probe.unlink()
                except OSError:
                    pass
            angle = max((0, 90, 180, 270), key=lambda a: (scores.get(a, 0), -a))
        except Exception:
            angle = 0
    rot = tmp / f"{stem}_rot.png"
    try:
        if angle in (90, 180, 270):
            img.rotate(-angle, expand=True).save(rot)
        else:
            img.save(rot)
    except Exception:
        return None
    return pre, rot


def extract_for_card(card: Path, occurrence_prefix: str) -> dict[str, set[str]]:
    """OCR one card crop with the four source groups and return label tokens."""
    groups: dict[str, set[str]] = {}
    if not card.is_file():
        return groups
    with tempfile.TemporaryDirectory(prefix="rear_ocr_") as tmpdir:
        tmp = Path(tmpdir)
        raw11 = _ocr(card, "11")
        raw6 = _ocr(card, "6")
        for name, text in (("raw11", raw11), ("raw6", raw6)):
            found = _card_label_tokens(text)
            if found:
                groups[name] = found
        prepared = _preprocess(card, tmp, occurrence_prefix)
        if prepared:
            pre, rot = prepared
            pre_text = _ocr(pre, "11") + "\n" + _ocr(pre, "6")
            rot_text = _ocr(rot, "6") + "\n" + _ocr(rot, "11")
            found = _card_label_tokens(pre_text)
            if found:
                groups["pre"] = found
            found = _card_label_tokens(rot_text)
            if found:
                groups["rot"] = found
            # Focused TOP-RIGHT crop of the oriented card: where Victorian
            # licences print "CARD NO. XXXXXXX". Upscaled so the small label
            # resolves even when the full-card pass misses it.
            try:
                upright = Image.open(rot).convert("L")
                w, h = upright.size
                crop = upright.crop((int(w * 0.42), 0, w, max(1, int(h * 0.50))))
                crop = crop.resize((max(1, crop.width * 2), max(1, crop.height * 2)), Image.LANCZOS)
                crop = ImageOps.autocontrast(crop)
                crop_path = tmp / f"{occurrence_prefix}_topright.png"
                crop.save(crop_path)
                tr_text = _ocr(crop_path, "6") + "\n" + _ocr(crop_path, "11")
                found = _card_label_tokens(tr_text)
                if found:
                    groups["topright"] = found
            except Exception:
                pass
    return groups


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--sidecar",
        default="/home/flak3dd/ocrdocs/data/rear_licences",
        help="rear-licences sidecar directory containing index.jsonl",
    )
    parser.add_argument("--apply", action="store_true", help="write updated index.jsonl (default dry run)")
    parser.add_argument("--limit", type=int, default=0, help="only inspect the first N rows (0 = all)")
    parser.add_argument("--workers", type=int, default=4, help="parallel tesseract workers")
    args = parser.parse_args()

    root = Path(args.sidecar)
    index = root / "index.jsonl"
    if not index.is_file():
        raise SystemExit("index.jsonl not found")
    rows = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines() if line.strip()]
    if args.limit and args.limit > 0:
        rows = rows[: args.limit]

    stats: Counter[str] = Counter()
    updated = 0

    def work(row: dict):
        occ = str(row.get("occurrenceKey") or "")
        card = root / str(row.get("cardAsset") or "")
        groups = extract_for_card(card, occ[:16])
        return row, groups

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        results = list(ex.map(work, rows))

    for row, groups in results:
        stats["rows_scanned"] += 1
        if not groups:
            stats["no_card_label"] += 1
            continue
        union: set[str] = set().union(*groups.values())
        if len(union) != 1:
            stats["ambiguous_or_multi_token"] += 1
            continue
        stats["single_candidate_rows"] += 1
        token = next(iter(union))
        support = sum(1 for tokens in groups.values() if token in tokens)
        if support < 2:
            stats["single_pass_only"] += 1
            continue
        if not is_format_valid(token):
            stats["format_invalid"] += 1
            continue
        stats["accepted"] += 1

        existing = row.get("extractedFields")
        if not isinstance(existing, dict):
            existing = {}
        if existing.get("cardNumber"):
            stats["existing_card_evidence"] += 1
            continue
        existing["cardNumber"] = token
        row["extractedFields"] = existing
        updated += 1
        stats["rows_updated"] += 1

    if args.apply and updated:
        backup = index.with_suffix(".jsonl.bak")
        shutil.copy2(index, backup)
        tmp = index.with_suffix(".jsonl.tmp")
        tmp.write_text(
            "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows),
            encoding="utf-8",
            newline="\n",
        )
        os.replace(tmp, index)

    report = {
        "mode": "apply" if args.apply else "dry-run",
        "rows_scanned": stats["rows_scanned"],
        "no_card_label": stats["no_card_label"],
        "single_candidate_rows": stats["single_candidate_rows"],
        "single_pass_only": stats["single_pass_only"],
        "ambiguous_or_multi_token": stats["ambiguous_or_multi_token"],
        "format_invalid": stats["format_invalid"],
        "accepted": stats["accepted"],
        "existing_card_evidence": stats["existing_card_evidence"],
        "rows_updated": updated if args.apply else stats["rows_updated"],
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
