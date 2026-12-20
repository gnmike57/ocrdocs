#!/usr/bin/env python3
"""Automatically locate key identifier values on their source document images and
persist normalized bounding boxes in SQLite (`identifier_bboxes`).

Why: the Compare/crop view used a centred default region. This pass finds the
identifier number on the page image the UI shows (`/api/documents/:id/preview`
rendering: PDF page 1 or the image, same aspect ratio) and stores a 0..1
normalized `{x, y, w, h}` box so the dialog opens on the real number.

Method (all local, images never leave the GX10):
  1. Enumerate every previewable `KeyIdentifier.sources[]` entry from the live
     API: `(documentId, identifier_kind, canonical_value)` pairs for passport,
     licence, licence_card, Medicare and card numbers.
  2. Render the source once at high resolution (PDF page 1 via pdftoppm scale
     2600; images via Pillow, EXIF-transposed, max side 2600, autocontrast) and
     run Tesseract TSV word boxes (psm 3 / 11 / 6). For each identifier, match
     the canonical letters+digits or its digits (>=6 digits) in a line of OCR
     words (with OCR letter/digit confusable normalization); the matched word
     group gives the bbox, padded slightly, averaged word confidence.
  3. For pairs Tesseract could not find, fall back to the local Ollama vision
     model (`qwen2.5vl:latest`) asked to ground the printed number (with the
     expected value/digits in the prompt). A VLM box is only accepted when a
     Tesseract re-read of the cropped region contains the identifier digits/alnum
     again (verification gate).
  4. Persist rows via SQLite (`--apply`) keyed by
     (document_id, identifier_kind, canonical_value); dry-run by default prints
     aggregate counts only — never identifier values, patient data or filenames.

Requires: Pillow, tesseract, pdftoppm, and (for fallback) Ollama on localhost.
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageOps

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

PREVIEWABLE_KINDS = ("passport", "licence", "licence_card", "medicare", "card")
CONFUSABLES = str.maketrans(
    {
        "O": "0",
        "Q": "0",
        "D": "0",
        "I": "1",
        "L": "1",
        "S": "5",
        "B": "8",
        "Z": "2",
        "G": "6",
        "T": "7",
    }
)
LABELS = {
    "passport": "passport number",
    "licence": "driver's licence number",
    "licence_card": "driver licence card number",
    "medicare": "Medicare card number",
    "card": "card number",
}
VLM_SCHEMA = {
    "type": "object",
    "properties": {
        "found": {"type": "boolean"},
        "x1": {"type": ["number", "null"]},
        "y1": {"type": ["number", "null"]},
        "x2": {"type": ["number", "null"]},
        "y2": {"type": ["number", "null"]},
    },
    "required": ["found", "x1", "y1", "x2", "y2"],
}


def norm_alnum(value: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", (value or "").upper())


def norm_confusable(value: str) -> str:
    return norm_alnum(value).translate(CONFUSABLES)


def parse_tsv_words(tsv_text: str) -> dict[tuple[int, int, int], list[dict]]:
    """Group Tesseract TSV word rows (level 5) by (block, paragraph, line)."""
    lines: dict[tuple[int, int, int], list[dict]] = {}
    for idx, line in enumerate((tsv_text or "").splitlines()):
        if idx == 0:
            continue
        parts = line.split("\t")
        if len(parts) < 12:
            continue
        try:
            level = int(parts[0])
            block, par, ln = int(parts[2]), int(parts[3]), int(parts[4])
            left, top, w, h = int(parts[6]), int(parts[7]), int(parts[8]), int(parts[9])
            conf = float(parts[10])
        except (ValueError, IndexError):
            continue
        if level != 5 or not parts[11].strip():
            continue
        lines.setdefault((block, par, ln), []).append(
            {"text": parts[11].strip(), "left": left, "top": top, "w": w, "h": h, "conf": conf}
        )
    for words in lines.values():
        words.sort(key=lambda w: w["left"])
    return lines


def match_bbox_in_lines(
    lines: dict[tuple[int, int, int], list[dict]],
    canonical: str,
    img_w: int,
    img_h: int,
) -> dict | None:
    """Find the identifier words in parsed OCR lines and return a normalized bbox.

    Matching preference: exact canonical alnum substring in the line's
    concatenated words, then the same under OCR confusable normalization, then
    the canonical digits (>=6 digits) under confusable normalization. Returns
    None when nothing matches. Box is padded slightly around the words.
    """
    canon_alnum = norm_alnum(canonical)
    canon_conf = norm_confusable(canonical)
    canon_digits = re.sub(r"[^0-9]", "", canonical)
    target_digits = canon_digits if len(canon_digits) >= 6 else ""
    matches: list[tuple[int, int, float, dict]] = []
    for words in lines.values():
        raw = ""
        mapping: list[int] = []
        for i, wd in enumerate(words):
            t = norm_alnum(wd["text"])
            for ch in t:
                raw += ch
                mapping.append(i)
        if not raw:
            continue
        candidates: list[tuple[str, int]] = []
        if canon_alnum and len(canon_alnum) >= 5:
            candidates.append((canon_alnum, 0))
        conf_raw = norm_confusable("".join(wd["text"] for wd in words))
        if canon_conf and len(canon_conf) >= 5:
            candidates.append((canon_conf, 1))
        if target_digits:
            candidates.append((target_digits, 2))

        for target, mode in candidates:
            if mode in (0, 1):
                # For mode 1 (confusable) build a mapping over confusable chars.
                if mode == 0:
                    search_text = raw
                    search_map = mapping
                else:
                    search_text = conf_raw
                    search_map = []
                    for i, wd in enumerate(words):
                        for _ in norm_confusable(wd["text"]):
                            search_map.append(i)
                pos = search_text.find(target)
                if pos < 0 or pos + len(target) > len(search_map):
                    continue
                idxs = sorted(set(search_map[pos : pos + len(target)]))
                sel = [words[i] for i in idxs]
                x1 = min(w["left"] for w in sel)
                y1 = min(w["top"] for w in sel)
                x2 = max(w["left"] + w["w"] for w in sel)
                y2 = max(w["top"] + w["h"] for w in sel)
                conf = sum(w["conf"] for w in sel) / len(sel)
                word_text = "".join(w["text"] for w in words)
                # exact-alnum check gives priority over confusable matches
                matches.append((mode, 1 if target in word_text else 0, conf, {"x1": x1, "y1": y1, "x2": x2, "y2": y2}))
                break
            else:
                # digits-only: rebuild confusable mapping over words but only retaining digits
                digit_text = ""
                digit_map: list[int] = []
                for i, wd in enumerate(words):
                    for ch in norm_confusable(wd["text"]):
                        if ch.isdigit():
                            digit_text += ch
                            digit_map.append(i)
                pos = digit_text.find(target)
                if pos < 0 or pos + len(target) > len(digit_map):
                    continue
                idxs = sorted(set(digit_map[pos : pos + len(target)]))
                sel = [words[i] for i in idxs]
                x1 = min(w["left"] for w in sel)
                y1 = min(w["top"] for w in sel)
                x2 = max(w["left"] + w["w"] for w in sel)
                y2 = max(w["top"] + w["h"] for w in sel)
                conf = sum(w["conf"] for w in sel) / len(sel)
                matches.append((3, 0, conf, {"x1": x1, "y1": y1, "x2": x2, "y2": y2}))
                break
    if not matches:
        return None
    matches.sort(key=lambda m: (m[0], -m[1], -m[2]))
    _, _, conf, box = matches[0]
    x1 = max(0, box["x1"] - max(4, int((box["x2"] - box["x1"]) * 0.12)))
    y1 = max(0, box["y1"] - max(4, int((box["y2"] - box["y1"]) * 0.35)))
    x2 = min(img_w, box["x2"] + max(4, int((box["x2"] - box["x1"]) * 0.12)))
    y2 = min(img_h, box["y2"] + max(4, int((box["y2"] - box["y1"]) * 0.35)))
    bw = max(1, x2 - x1)
    bh = max(1, y2 - y1)
    return {
        "x": round(x1 / img_w, 5),
        "y": round(y1 / img_h, 5),
        "w": round(bw / img_w, 5),
        "h": round(bh / img_h, 5),
        "confidence": round(conf, 1),
    }


def render_source(path: str, mime: str, tmpdir: Path) -> Image.Image | None:
    """Render the same page image the UI shows: PDF page 1 or the image, grayscale."""
    try:
        if mime == "application/pdf":
            prefix = str(tmpdir / "page")
            subprocess.run(
                ["pdftoppm", "-jpeg", "-f", "1", "-l", "1", "-singlefile", "-scale-to", "2600", path, prefix],
                capture_output=True,
                timeout=45,
            )
            fp = Path(prefix + ".jpg")
            if not fp.is_file():
                return None
            img = Image.open(fp).convert("L")
        else:
            img = ImageOps.exif_transpose(Image.open(path)).convert("L")
            if max(img.size) > 2600:
                img.thumbnail((2600, 2600), Image.LANCZOS)
        img = ImageOps.autocontrast(img)
        return img
    except Exception:
        return None


def tess_tsv(img_path: Path, psm: str) -> str:
    try:
        out = subprocess.run(
            ["tesseract", str(img_path), "stdout", "--psm", psm, "tsv"],
            capture_output=True,
            text=True,
            timeout=60,
        )
        return out.stdout or ""
    except Exception:
        return ""


def parse_vlm_bbox(out: dict | None) -> dict | None:
    if not isinstance(out, dict) or out.get("found") is not True:
        return None
    try:
        x1, y1, x2, y2 = (float(out[k]) for k in ("x1", "y1", "x2", "y2"))
    except Exception:
        return None
    x1, x2 = sorted((max(0.0, min(1000.0, x1)), max(0.0, min(1000.0, x2))))
    y1, y2 = sorted((max(0.0, min(1000.0, y1)), max(0.0, min(1000.0, y2))))
    if x2 - x1 < 20 or y2 - y1 < 8:
        return None
    if (x2 - x1) > 900 or (y2 - y1) > 700:
        return None
    return {
        "x": round(x1 / 1000, 5),
        "y": round(y1 / 1000, 5),
        "w": round((x2 - x1) / 1000, 5),
        "h": round((y2 - y1) / 1000, 5),
    }


def verify_vlm_crop(preview_img: Image.Image, box: dict, canonical: str) -> bool:
    """Re-read the proposed crop and require the identifier text to appear again."""
    try:
        w, h = preview_img.size
        x1 = max(0, int((box["x"] - 0.015) * w))
        y1 = max(0, int((box["y"] - 0.015) * h))
        x2 = min(w, int((box["x"] + box["w"] + 0.015) * w))
        y2 = min(h, int((box["y"] + box["h"] + 0.015) * h))
        if x2 - x1 < 10 or y2 - y1 < 6:
            return False
        crop = preview_img.crop((x1, y1, x2, y2))
        if crop.width < 600:
            sc = 600 / max(1, crop.width)
            crop = crop.resize((600, max(1, int(crop.height * sc))), Image.LANCZOS)
        crop = ImageOps.autocontrast(crop.convert("L"))
        with tempfile.TemporaryDirectory() as td:
            fp = Path(td) / "crop.png"
            crop.save(fp)
            txt = ""
            for psm in ("7", "6"):
                try:
                    out = subprocess.run(
                        ["tesseract", str(fp), "stdout", "--psm", psm],
                        capture_output=True,
                        text=True,
                        timeout=30,
                    )
                    txt += " " + (out.stdout or "")
                except Exception:
                    pass
    except Exception:
        return False
    alnum = norm_confusable(txt)
    canon_conf = norm_confusable(canonical)
    digits = re.sub(r"[^0-9]", "", canonical)
    if canon_conf and len(canon_conf) >= 5 and canon_conf in alnum:
        return True
    if len(digits) >= 6 and digits in re.sub(r"[^0-9]", "", alnum):
        return True
    return False


def ask_vlm_bbox(
    preview_b64: str, kind: str, canonical: str, value: str, model: str, url: str, timeout: int
) -> dict | None:
    label = LABELS.get(kind, "identifier number")
    digits = re.sub(r"[^0-9]", "", canonical)
    prompt = (
        f"This is a scan/photo of an identity document. Locate the printed {label} on the document. "
        f"The value is printed approximately as: {value or canonical} (digits {digits}). "
        "Find the exact printed number text and return its tight bounding box in normalized 0..1000 coordinates "
        "relative to the whole image: x1, y1 (top-left), x2, y2 (bottom-right). If you cannot see it set found=false "
        "and nulls. Reply with JSON only."
    )
    body = {
        "model": model,
        "stream": False,
        "format": VLM_SCHEMA,
        "think": False,
        "options": {"temperature": 0, "num_predict": 200},
        "keep_alive": "2m",
        "messages": [{"role": "user", "content": prompt, "images": [preview_b64]}],
    }
    req = urllib.request.Request(url, json.dumps(body).encode("utf-8"), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        content = (data.get("message") or {}).get("content") or ""
        try:
            return json.loads(content)
        except Exception:
            m = re.search(r"\{[\s\S]*\}", content)
            return json.loads(m.group(0)) if m else None
    except Exception:
        return None


def api_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def collect_pairs(api: str, limit: int) -> list[dict]:
    ids = api_json(api + "/api/identities").get("identities", [])
    pairs: list[dict] = []
    seen: set[tuple[str, str, str]] = set()
    for summary in ids:
        detail = api_json(api + "/api/identities/" + str(summary.get("identityId")))
        for k in detail.get("keyIdentifiers") or []:
            kind = str(k.get("kind") or "")
            canonical = str(k.get("canonical") or "").upper()
            value = str(k.get("value") or "")
            if kind not in PREVIEWABLE_KINDS or not canonical:
                continue
            for src in k.get("sources") or []:
                mime = str(src.get("mimeType") or "")
                if not (mime.startswith("image/") or mime == "application/pdf"):
                    continue
                doc_id = str(src.get("documentId") or "")
                if not doc_id:
                    continue
                key = (doc_id, kind, canonical)
                if key in seen:
                    continue
                seen.add(key)
                pairs.append(
                    {
                        "documentId": doc_id,
                        "kind": kind,
                        "canonical": canonical,
                        "value": value,
                        "mime": mime,
                    }
                )
                if limit and len(pairs) >= limit:
                    return pairs
    return pairs


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", default="/home/flak3dd/ocrdocs/data/app.db")
    parser.add_argument("--api", default="http://127.0.0.1:3000")
    parser.add_argument("--apply", action="store_true", help="write identifier_bboxes rows (default dry run)")
    parser.add_argument("--limit", type=int, default=0, help="only inspect the first N pairs (0 = all)")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--no-vlm", action="store_true", help="skip the local Ollama VLM fallback")
    parser.add_argument("--vlm-model", default="qwen2.5vl:latest")
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434/api/chat")
    parser.add_argument("--vlm-timeout", type=int, default=300)
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.is_file():
        raise SystemExit("database not found")
    started = time.time()
    stats: Counter[str] = Counter()
    pairs = collect_pairs(args.api, args.limit)
    stats["pairs"] = len(pairs)
    by_kind = Counter(p["kind"] for p in pairs)
    stats.update({f"kind_{k}": v for k, v in by_kind.items()})

    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS identifier_bboxes (
          document_id TEXT NOT NULL, identifier_kind TEXT NOT NULL, canonical_value TEXT NOT NULL,
          x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
          source TEXT NOT NULL DEFAULT 'auto', confidence REAL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (document_id, identifier_kind, canonical_value)
        )
        """
    )
    doc_paths: dict[str, str] = {}
    for doc_id in {p["documentId"] for p in pairs}:
        row = conn.execute("SELECT original_path FROM documents WHERE id = ?", (doc_id,)).fetchone()
        if row and row[0]:
            doc_paths[doc_id] = str(row[0])

    grouped: dict[str, list[dict]] = defaultdict(list)
    for p in pairs:
        grouped[p["documentId"]].append(p)

    def analyze_doc(doc_entries: tuple[str, list[dict]]):
        doc_id, items = doc_entries
        src = doc_paths.get(doc_id)
        if not src or not Path(src).is_file():
            return [(p, None, "no_source") for p in items]
        if items[0]["mime"] != "application/pdf" and not Path(src).is_file():
            return [(p, None, "no_source") for p in items]
        out: list[tuple[dict, dict | None, str | None]] = []
        try:
            with tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                img = render_source(src, items[0]["mime"], tmp)
                if img is None:
                    return [(p, None, "render_failed") for p in items]
                fp = tmp / "ocr.png"
                img.save(fp)
                parsed: dict[str, dict[tuple[int, int, int], list[dict]]] = {}
                for psm in ("3", "11", "6"):
                    parsed[psm] = parse_tsv_words(tess_tsv(fp, psm))
                for p in items:
                    found = None
                    for psm in ("3", "11", "6"):
                        cand = match_bbox_in_lines(parsed[psm], p["canonical"], img.width, img.height)
                        if cand:
                            cand["psm"] = psm
                            found = cand
                            break
                    out.append((p, found, None if found else "tess_no_match"))
        except Exception as exc:  # noqa: BLE001
            return [(p, None, f"error_{type(exc).__name__}") for p in items]
        return out

    results: list[tuple[dict, dict | None, str | None]] = []
    done_docs = 0
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        for chunk in ex.map(analyze_doc, grouped.items()):
            results.extend(chunk)
            done_docs += 1
            if done_docs % 20 == 0 or done_docs == len(grouped):
                matched_so_far = sum(1 for _p, _b, _r in results if _b)
                print(
                    f"[bbox] tesseract docs {done_docs}/{len(grouped)} matched_pairs={matched_so_far}",
                    file=sys.stderr,
                    flush=True,
                )

    for p, box, reason in results:
        if box:
            stats["tesseract_matched"] += 1
            stats[f"tesseract_kind_{p['kind']}"] += 1
            stats["tesseract_psm_" + str(box.get("psm"))] += 1
        elif reason:
            stats["no_tesseract_" + str(reason)] += 1

    saved_rows = 0
    pending_vlm = [(p, box) for p, box, _ in results if not box]
    pending_vlm_boxes: dict[tuple[str, str, str], dict] = {}

    if not args.no_vlm and pending_vlm:
        # Group by document so the preview image is fetched/decoded once per doc.
        preview_cache: dict[str, tuple[str, Image.Image]] = {}
        for vlm_idx, (p, box) in enumerate(pending_vlm, start=1):
            if vlm_idx % 10 == 0 or vlm_idx == len(pending_vlm):
                print(
                    f"[bbox] vlm {vlm_idx}/{len(pending_vlm)} verified={stats['vlm_verified']}",
                    file=sys.stderr,
                    flush=True,
                )
            stats["vlm_attempted"] += 1
            doc_id = p["documentId"]
            if doc_id not in preview_cache:
                try:
                    with urllib.request.urlopen(
                        f"{args.api}/api/documents/{doc_id}/preview", timeout=30
                    ) as resp:
                        data = resp.read()
                    img = Image.open(io.BytesIO(data)).convert("RGB")
                    buf = io.BytesIO()
                    img.thumbnail((1600, 1600), Image.LANCZOS)
                    img.save(buf, "JPEG", quality=92)
                    preview_cache[doc_id] = (base64.b64encode(buf.getvalue()).decode("ascii"), img)
                except Exception:
                    preview_cache[doc_id] = ("", Image.new("RGB", (1, 1)))
            b64, preview_img = preview_cache[doc_id]
            if not b64:
                stats["vlm_preview_failed"] += 1
                continue
            out = ask_vlm_bbox(b64, p["kind"], p["canonical"], p["value"], args.vlm_model, args.ollama_url, args.vlm_timeout)
            parsed = parse_vlm_bbox(out)
            if not parsed:
                stats["vlm_not_found"] += 1
                continue
            stats["vlm_found"] += 1
            if not verify_vlm_crop(preview_img, parsed, p["canonical"]):
                stats["vlm_verify_failed"] += 1
                continue
            stats["vlm_verified"] += 1
            stats["vlm_kind_" + p["kind"]] += 1
            pending_vlm_boxes[(p["documentId"], p["kind"], p["canonical"])] = parsed

    # Persist boxes: tesseract results + verified VLM fallbacks.
    rows_to_write: list[tuple] = []
    for p, box, _ in results:
        if box:
            rows_to_write.append(
                (
                    p["documentId"],
                    p["kind"],
                    p["canonical"],
                    box["x"],
                    box["y"],
                    box["w"],
                    box["h"],
                    "auto-tesseract",
                    box.get("confidence"),
                )
            )
    for (doc_id, kind, canonical), box in pending_vlm_boxes.items():
        rows_to_write.append(
            (doc_id, kind, canonical, box["x"], box["y"], box["w"], box["h"], "auto-vlm", None)
        )
    stats["rows_to_write"] = len(rows_to_write)
    if args.apply:
        with conn:
            for row in rows_to_write:
                conn.execute(
                    """
                    INSERT INTO identifier_bboxes
                      (document_id, identifier_kind, canonical_value, x, y, w, h, source, confidence, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                    ON CONFLICT(document_id, identifier_kind, canonical_value) DO UPDATE SET
                      x = excluded.x, y = excluded.y, w = excluded.w, h = excluded.h,
                      source = excluded.source, confidence = excluded.confidence, updated_at = datetime('now')
                    """,
                    row,
                )
        saved_rows = len(rows_to_write)
    conn.close()

    stats["rows_written"] = saved_rows if args.apply else 0
    stats["elapsed_s"] = round(time.time() - started, 1)
    print(json.dumps({"mode": "apply" if args.apply else "dry-run", **dict(sorted(stats.items()))}, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
