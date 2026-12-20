#!/usr/bin/env python3
"""Find rear-side Australian driver-licence images across the LlamaParse corpus.

The scan is local. It uses a visually identified rear-licence exemplar plus CLIP
zero-shot retrieval to inspect every page, then asks the local vision model to
verify and crop each candidate. No source image is sent to a hosted service.

Typical run from this directory:

    $env:PYTHONPATH = "$env:TEMP\\opencode\\clip_deps"
    $env:HF_HOME = "$env:USERPROFILE\\.cache\\huggingface"
    $env:HF_HUB_DISABLE_XET = "1"
    python extract_rear_licences.py

Outputs (default):
    data/rear_licence_corpus/cards/       one rear-card crop per source occurrence
    data/rear_licence_corpus/pages/       the complete verified source page
    data/rear_licence_corpus/unique_cards/ de-duplicated representatives
    data/rear_licence_corpus/index.jsonl confirmed source-to-output mapping
    data/rear_licence_corpus/summary.csv
    data/rear_licence_corpus/report.json
    data/rear_licence_scan_work/          resumable CLIP and verification records

The source data contains identity documents. Keep the output private.
"""
from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

from PIL import Image, ImageOps, ImageSequence

Image.MAX_IMAGE_PIXELS = None

LIST_DEFAULT = r"results\rc_llamacloud_list_by_pages.txt"
EXTRACT_DEFAULT = r"results\rc_extract.jsonl"
OUT_DEFAULT = r"data\rear_licence_corpus"
WORK_DEFAULT = r"data\rear_licence_scan_work"
EXEMPLAR_DEFAULT = r"C:\Users\lnxzf\Desktop\Recovered_C\Licence BACK.jpg"
VISION_URL_DEFAULT = "http://localhost:8000"
VISION_MODEL_DEFAULT = "qwen-abliterated"
CLIP_MODEL_DEFAULT = "openai/clip-vit-base-patch32"

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}
LICENCE_FIELDS = {"drivers_licence_number", "licence_state", "licence_expiry", "card_number_masked"}

# Evidence read from the rear card crop itself. Used by the server's
# `placeRears` to link a rear card to the front licence / profile it belongs
# to (full expiry, the big `MM-YY` month/year mark, licence/card number and
# any name fragments printed on the back). All fields nullable; the model is
# told to answer null rather than guess.
REAR_EVIDENCE_SCHEMA = {
    "type": "object",
    "properties": {
        "expiryFull": {"type": ["string", "null"], "description": "Full printed expiry date, e.g. 03-03-1999 or 03/03/1999, or null"},
        "expiryMonth": {"type": ["integer", "null"], "minimum": 1, "maximum": 12},
        "expiryYear": {"type": ["integer", "null"], "description": "Four-digit expiry year, e.g. 1999, or null"},
        "licenceNumber": {"type": ["string", "null"], "description": "Licence number printed on the card, or null"},
        "cardNumber": {"type": ["string", "null"], "description": "Card number printed on the card if distinct, or null"},
        "familyName": {"type": ["string", "null"]},
        "givenName": {"type": ["string", "null"]},
        "dob": {"type": ["string", "null"], "description": "DOB printed on the card, or null"},
        "state": {"type": ["string", "null"], "description": "Issuing state, e.g. VIC, or null"},
    },
    "required": [
        "expiryFull",
        "expiryMonth",
        "expiryYear",
        "licenceNumber",
        "cardNumber",
        "familyName",
        "givenName",
        "dob",
        "state",
    ],
}

REAR_PROMPTS = [
    "a scan or photo of the back of a Victorian driver licence card, with no portrait, conditions, expiry date and a barcode",
    "the reverse side of an Australian driving licence, with large black number groups, CARRY LICENCE WHEN DRIVING, an address-change notice and a barcode",
    "a green and white Australian driver licence back with CONDITIONS and CARRY LICENCE WHEN DRIVING printed on it",
    "a scanned rear side of an Australian driver licence card with no human photograph",
]
FRONT_PROMPTS = [
    "the front of an Australian driver licence card with a visible portrait, name, address and expiry date",
    "a close scan of a driver's licence identity card showing the holder's photograph",
    "a Victorian driver licence front with a large ID photo and the words DRIVER LICENCE VICTORIA AUSTRALIA",
]
OTHER_PROMPTS = [
    "a general page of an Australian legal, bank or financial document that is not a driver licence",
    "a multi-page contract, invoice, statement or letter on white paper",
    "an ordinary photograph of people, objects or scenery",
    "a computer screenshot or a page containing no physical identity card",
]
CLASS_NAMES = ["rear", "front", "other"]
CLASS_PROMPTS = REAR_PROMPTS + FRONT_PROMPTS + OTHER_PROMPTS

VISION_SCHEMA = {
    "type": "object",
    "properties": {
        "category": {
            "type": "string",
            "enum": ["rear_licence", "front_licence", "mixed_licences", "not_licence"],
        },
        "has_visible_card": {"type": "boolean"},
        "portrait_visible": {"type": "boolean"},
        "rear_text_visible": {"type": "boolean"},
        "confidence": {"type": "number", "minimum": 0, "maximum": 1},
        "front_bbox": {
            "type": ["array", "null"],
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
        },
        "rear_bbox": {
            "type": ["array", "null"],
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
        },
        "evidence": REAR_EVIDENCE_SCHEMA,
    },
    "required": [
        "category",
        "has_visible_card",
        "portrait_visible",
        "rear_text_visible",
        "confidence",
        "front_bbox",
        "rear_bbox",
        "evidence",
    ],
}
VISION_PROMPT = """Decide whether the page visibly contains a physical Australian driver-licence CARD, and which side. Default to not_licence. Blank pages, architectural plans, contracts, bleed-through, and documents that merely use the word licence are not_licence. A front_licence must show the actual card and a visible human portrait. A rear_licence must show the actual card, have no portrait, and show printed rear information such as CONDITIONS, CARRY LICENCE WHEN DRIVING, grouped large numbers, expiry, barcode, or change-of-address instructions. Set rear_text_visible only when those marks are visibly printed on the card, not guessed from faint show-through. mixed_licences means distinct actual front and rear cards are both visible. Return tight xyxy boxes normalized 0..1000; null when absent.

Then read evidence from the REAR card only (never from any front card on the same page). Find the big expiry marking that Australian licence backs print prominently as month and two-digit year (e.g. `03-99` = March 1999): put the month and four-digit year in expiryMonth/expiryYear, or null if illegible. If a full date expiry is printed, put it in expiryFull (or null). Copy any licence number, card number, family name, given name, date of birth or state printed on the rear card into the matching field, or null when not visible. Never guess a digit that is not clearly printed."""


def log(message: str) -> None:
    print(message, flush=True)


def load_jsonl(path: Path) -> Iterator[dict]:
    if not path.exists():
        return
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            try:
                row = json.loads(line)
            except (json.JSONDecodeError, TypeError):
                continue
            if isinstance(row, dict):
                yield row


def write_jsonl(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        fh.flush()


def rewrite_jsonl(path: Path, rows: Iterable[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def natural_key(value: str) -> List[Any]:
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", value)]


def sanitize(value: str, limit: int = 72) -> str:
    value = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("_")
    return (value or "item")[:limit]


def path_token(path: str) -> str:
    return hashlib.sha256(path.encode("utf-8")).hexdigest()[:10]


def page_key(file: str, page: int, part: str = "") -> str:
    return json.dumps([file, int(page), part], ensure_ascii=False, separators=(",", ":"))


def load_paths(list_path: Path, limit: int = 0) -> List[str]:
    paths: List[str] = []
    seen = set()
    for raw in list_path.read_text(encoding="utf-8-sig").splitlines():
        value = raw.strip().strip('"')
        if not value or value in seen:
            continue
        seen.add(value)
        paths.append(value)
    return paths[:limit] if limit else paths


def latest_extract_rows(path: Path) -> Dict[str, dict]:
    latest: Dict[str, dict] = {}
    for row in load_jsonl(path):
        file = row.get("file")
        if file:
            latest[str(file)] = row
    return latest


def licence_hints(extract_path: Path) -> Dict[str, List[str]]:
    hints: Dict[str, List[str]] = {}
    for file, row in latest_extract_rows(extract_path).items():
        reasons: List[str] = []
        if row.get("document_type") == "drivers_licence":
            reasons.append("llamaparse_type")
        fields = row.get("fields") or []
        if any(f.get("name") in LICENCE_FIELDS for f in fields if isinstance(f, dict)):
            reasons.append("licence_fields")
        reasoning = str(row.get("type_reasoning") or "")
        if re.search(r"driver[ '\-]*licen[cs]e", reasoning, re.I):
            reasons.append("llamaparse_reasoning")
        name = Path(file).name
        if re.search(r"licen[cs]e", name, re.I) and re.search(r"\b(back|rear|reverse)\b", name, re.I):
            reasons.append("filename")
        if reasons:
            hints[file] = reasons
    return hints


def render_pdf_page(path: Path, page_number: int, max_side: int) -> Image.Image:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(path))
    page = None
    try:
        if page_number < 1 or page_number > len(doc):
            raise IndexError(f"page {page_number} outside 1..{len(doc)}")
        page = doc[page_number - 1]
        width, height = page.get_size()
        scale = max_side / max(float(width), float(height), 1.0)
        bitmap = page.render(scale=scale)
        try:
            image = bitmap.to_pil().convert("RGB")
        finally:
            close = getattr(bitmap, "close", None)
            if close:
                close()
        return image
    finally:
        if page is not None:
            page.close()
        doc.close()


def load_embedded_docx_images(path: Path) -> Iterator[Tuple[str, Image.Image]]:
    with zipfile.ZipFile(path) as archive:
        members = sorted(
            (
                name
                for name in archive.namelist()
                if name.lower().startswith("word/media/") and not name.endswith("/")
            ),
            key=natural_key,
        )
        for member in members:
            try:
                with archive.open(member) as fh:
                    with Image.open(io.BytesIO(fh.read())) as opened:
                        yield member, ImageOps.exif_transpose(opened).convert("RGB")
            except Exception:
                continue


def iter_source_pages(path: Path, max_side: int) -> Iterator[Tuple[int, str, Image.Image]]:
    ext = path.suffix.lower()
    if ext == ".pdf":
        import pypdfium2 as pdfium

        doc = pdfium.PdfDocument(str(path))
        try:
            for index in range(len(doc)):
                page = doc[index]
                try:
                    width, height = page.get_size()
                    scale = max_side / max(float(width), float(height), 1.0)
                    bitmap = page.render(scale=scale)
                    try:
                        image = bitmap.to_pil().convert("RGB")
                    finally:
                        close = getattr(bitmap, "close", None)
                        if close:
                            close()
                    yield index + 1, "", image
                finally:
                    page.close()
        finally:
            doc.close()
        return

    if ext == ".docx":
        for member, image in load_embedded_docx_images(path):
            image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            yield 1, member, image
        return

    if ext in IMAGE_EXTS:
        with Image.open(path) as opened:
            frames = list(ImageSequence.Iterator(opened)) if getattr(opened, "n_frames", 1) > 1 else [opened]
            for index, frame in enumerate(frames, 1):
                image = ImageOps.exif_transpose(frame.copy()).convert("RGB")
                image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                yield index, "", image
        return

    raise ValueError(f"unsupported extension {ext or '<none>'}")


def render_candidate(row: dict, max_side: int) -> Image.Image:
    path = Path(row["file"])
    page = int(row.get("page") or 1)
    part = str(row.get("part") or "")
    ext = path.suffix.lower()
    if ext == ".pdf":
        return render_pdf_page(path, page, max_side)
    if ext == ".docx":
        wanted = part
        for member, image in load_embedded_docx_images(path):
            if member == wanted:
                image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                return image
        raise FileNotFoundError(f"embedded image not found: {wanted}")
    for index, _part, image in iter_source_pages(path, max_side):
        if index == page:
            return image
    raise IndexError(f"page {page} not found")


def load_transformers():
    try:
        import torch
        from transformers import CLIPModel, CLIPProcessor
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(
            "CLIP dependencies are unavailable. Set PYTHONPATH to the temporary clip_deps directory "
            f"used for this scan. Import failed with {type(exc).__name__}: {exc}"
        ) from exc
    return torch, CLIPModel, CLIPProcessor


def normalized(torch, values):
    # transformers 5.x returns a model output whose pooler_output is projected;
    # older releases return the projected tensor directly.
    if hasattr(values, "pooler_output"):
        values = values.pooler_output
    return values / values.norm(p=2, dim=-1, keepdim=True).clamp_min(1e-12)


def build_clip(model, processor, torch, exemplar: Path):
    text_inputs = processor(text=CLASS_PROMPTS, return_tensors="pt", padding=True)
    with torch.inference_mode():
        text_features = normalized(torch, model.get_text_features(**text_inputs))
        class_features = []
        start = 0
        for count in (len(REAR_PROMPTS), len(FRONT_PROMPTS), len(OTHER_PROMPTS)):
            group = normalized(torch, text_features[start : start + count].mean(dim=0, keepdim=True))[0]
            class_features.append(group)
            start += count
        class_matrix = torch.stack(class_features)
        exemplar_image = ImageOps.exif_transpose(Image.open(exemplar)).convert("RGB")
        seed_inputs = processor(images=exemplar_image, return_tensors="pt")
        seed = normalized(torch, model.get_image_features(**seed_inputs))[0]
    return class_matrix, seed


def clip_scan(args: argparse.Namespace, paths: List[str]) -> Path:
    torch, CLIPModel, CLIPProcessor = load_transformers()
    torch.set_num_threads(max(1, min(os.cpu_count() or 4, 32)))
    local_only = not args.download_model
    model = CLIPModel.from_pretrained(args.clip_model, local_files_only=local_only).eval()
    processor = CLIPProcessor.from_pretrained(args.clip_model, local_files_only=local_only)
    class_matrix, seed = build_clip(model, processor, torch, args.exemplar)
    logit_scale = float(model.logit_scale.detach().exp().item())

    work = args.work
    work.mkdir(parents=True, exist_ok=True)
    scores_path = work / "clip_scores.jsonl"
    done = set() if args.force else {str(r.get("key")) for r in load_jsonl(scores_path) if r.get("key")}

    total_pages = 0
    rendered_pages = 0
    reused_pages = 0
    failed_files = 0
    started = time.time()
    batch_images: List[Image.Image] = []
    batch_meta: List[dict] = []

    def flush() -> None:
        nonlocal batch_images, batch_meta
        if not batch_images:
            return
        inputs = processor(images=batch_images, return_tensors="pt")
        with torch.inference_mode():
            features = normalized(torch, model.get_image_features(**inputs))
            logits = logit_scale * features @ class_matrix.T
            probabilities = logits.softmax(dim=1).cpu().numpy()
            similarities = (features @ seed).cpu().numpy()
        for meta, probs, similarity in zip(batch_meta, probabilities, similarities):
            row = {
                **meta,
                "rear_score": round(float(probs[0]), 6),
                "front_score": round(float(probs[1]), 6),
                "other_score": round(float(probs[2]), 6),
                "seed_similarity": round(float(similarity), 6),
                "width": meta["render_width"],
                "height": meta["render_height"],
            }
            row.pop("render_width", None)
            row.pop("render_height", None)
            write_jsonl(scores_path, row)
        batch_images = []
        batch_meta = []

    log(f"CLIP scan: {len(paths):,} source files, exemplar={args.exemplar}")
    for file_index, source in enumerate(paths, 1):
        path = Path(source)
        if not path.is_file():
            failed_files += 1
            write_jsonl(scores_path, {"key": page_key(source, 0), "file": source, "page": 0, "part": "", "error": "missing"})
            continue
        try:
            pages = iter_source_pages(path, args.render_side)
            for page, part, image in pages:
                total_pages += 1
                key = page_key(source, page, part)
                if key in done:
                    reused_pages += 1
                    image.close()
                    continue
                batch_images.append(image)
                batch_meta.append(
                    {
                        "key": key,
                        "file": source,
                        "page": page,
                        "part": part,
                        "render_width": image.width,
                        "render_height": image.height,
                    }
                )
                if len(batch_images) >= args.batch_size:
                    rendered_pages += len(batch_images)
                    flush()
                if total_pages % 500 == 0:
                    elapsed = max(0.001, time.time() - started)
                    log(f"  rendered {total_pages:,} pages; {rendered_pages / elapsed:.1f} new pages/s")
        except Exception as exc:  # noqa: BLE001 - one corrupt recovered-drive file must not stop the scan
            failed_files += 1
            key = page_key(source, 0)
            if key not in done:
                write_jsonl(
                    scores_path,
                    {
                        "key": key,
                        "file": source,
                        "page": 0,
                        "part": "",
                        "error": f"{type(exc).__name__}: {exc}"[:300],
                    },
                )
            log(f"  render failed: {path.name[:80]} ({type(exc).__name__})")
    rendered_pages += len(batch_images)
    flush()
    log(
        f"CLIP complete: {total_pages:,} pages seen, {rendered_pages:,} scored, "
        f"{reused_pages:,} reused, {failed_files:,} file failures, {time.time() - started:.1f}s"
    )
    return scores_path


def select_candidates(args: argparse.Namespace, scores_path: Path, hints: Dict[str, List[str]]) -> Path:
    candidates: List[dict] = []
    score_rows = 0
    for row in load_jsonl(scores_path):
        if row.get("error"):
            continue
        score_rows += 1
        rear = float(row.get("rear_score") or 0)
        front = float(row.get("front_score") or 0)
        seed = float(row.get("seed_similarity") or 0)
        reasons: List[str] = []
        if rear >= args.min_rear_score:
            reasons.append("rear_probability")
        if rear >= args.soft_rear_score and rear >= front * args.rear_front_margin:
            reasons.append("soft_rear_probability")
        if seed >= args.min_seed_similarity:
            reasons.append("exemplar_similarity")
        if row.get("file") in hints:
            reasons.append("llamaparse_licence_hint:" + ",".join(hints[row["file"]]))
        if reasons:
            candidates.append({**row, "candidate_reasons": reasons})
    out = args.work / "candidates.jsonl"
    rewrite_jsonl(out, candidates)
    log(f"Candidate selection: {len(candidates):,} of {score_rows:,} scored pages")
    from collections import Counter

    counts = Counter(reason.split(":", 1)[0] for row in candidates for reason in row["candidate_reasons"])
    log("  reasons: " + ", ".join(f"{key}={value}" for key, value in sorted(counts.items())))
    return out


def encode_jpeg(image: Image.Image, max_side: int = 1400, quality: int = 90) -> str:
    prepared = image.copy()
    prepared.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    prepared.save(buf, "JPEG", quality=quality, optimize=True)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def ask_vision(image: Image.Image, args: argparse.Namespace) -> dict:
    parsed = urllib.parse.urlparse(args.vision_url)
    if parsed.scheme != "http" or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise ValueError("vision URL must be a local http://localhost endpoint; source pages stay private")
    body = {
        "model": args.vision_model,
        "temperature": 0,
        "max_tokens": 500,
        "chat_template_kwargs": {"enable_thinking": False},
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "rear_licence_side", "schema": VISION_SCHEMA},
        },
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": encode_jpeg(image)}},
                    {"type": "text", "text": VISION_PROMPT},
                ],
            }
        ],
    }
    request = urllib.request.Request(
        args.vision_url.rstrip("/") + "/v1/chat/completions",
        json.dumps(body).encode("utf-8"),
        {"Content-Type": "application/json"},
    )
    last_error: Optional[Exception] = None
    for attempt in range(2):
        try:
            with urllib.request.urlopen(request, timeout=args.vision_timeout) as response:
                raw = json.loads(response.read().decode("utf-8"))
            content = raw["choices"][0]["message"]["content"]
            result = json.loads(content) if isinstance(content, str) else content
            if result.get("category") not in {
                "rear_licence",
                "front_licence",
                "mixed_licences",
                "not_licence",
            }:
                raise ValueError("invalid category in model response")
            return result
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            if attempt == 0:
                time.sleep(0.5)
    raise RuntimeError(f"{type(last_error).__name__}: {last_error}")


def valid_bbox(value: Any) -> Optional[List[float]]:
    if not isinstance(value, list) or len(value) != 4:
        return None
    try:
        x1, y1, x2, y2 = (float(x) for x in value)
    except (TypeError, ValueError):
        return None
    x1, x2 = sorted((max(0.0, min(1000.0, x1)), max(0.0, min(1000.0, x2))))
    y1, y2 = sorted((max(0.0, min(1000.0, y1)), max(0.0, min(1000.0, y2))))
    if x2 - x1 < 20 or y2 - y1 < 20:
        return None
    return [x1, y1, x2, y2]


def crop_bbox(image: Image.Image, bbox: Sequence[float]) -> Image.Image:
    x1, y1, x2, y2 = bbox
    left = int(image.width * x1 / 1000.0)
    top = int(image.height * y1 / 1000.0)
    right = int(image.width * x2 / 1000.0)
    bottom = int(image.height * y2 / 1000.0)
    return image.crop((left, top, right, bottom))


def normalise_evidence(raw: Any) -> Dict[str, Any]:
    """Clean the model's rear-card evidence: valid months/years only, no guesses.

    Mirrors server/services/rearLicenceEvidence.ts so the sidecar never carries
    an impossible month or a value the server would drop anyway.
    """
    out: Dict[str, Any] = {}
    if not isinstance(raw, dict):
        return out

    def text(key: str, limit: int = 80) -> Optional[str]:
        value = raw.get(key)
        if isinstance(value, str):
            cleaned = " ".join(value.split()).strip()
            if cleaned and cleaned.lower() not in {"null", "none", "n/a", "unknown"}:
                return cleaned[:limit]
        return None

    def as_int(value: Any) -> Optional[int]:
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.strip().isdigit():
            return int(value.strip())
        return None

    expiry_full = text("expiryFull", 40)
    if expiry_full:
        out["expiryFull"] = expiry_full
    month = as_int(raw.get("expiryMonth"))
    year = as_int(raw.get("expiryYear"))
    if month is not None and 1 <= month <= 12:
        out["expiryMonth"] = month
    if year is not None:
        if 0 <= year <= 99:
            year = 2000 + year if year < 30 else 1900 + year
        if 1900 <= year <= 2100:
            out["expiryYear"] = year
    if ("expiryMonth" in out) != ("expiryYear" in out):
        # A half-read month/year is not evidence: drop both rather than guess.
        out.pop("expiryMonth", None)
        out.pop("expiryYear", None)
    for key, limit in (
        ("licenceNumber", 40),
        ("cardNumber", 40),
        ("familyName", 60),
        ("givenName", 60),
        ("dob", 40),
        ("state", 12),
    ):
        value = text(key, limit)
        if value:
            out[key] = value
    return out


def output_stem(row: dict) -> str:
    source = Path(row["file"])
    page = int(row.get("page") or 1)
    part = sanitize(Path(str(row.get("part") or "media")).stem, 28)
    return f"{sanitize(source.stem, 58)}__p{page}__{part}__{path_token(str(source))}"


def verify_candidate(row: dict, args: argparse.Namespace) -> dict:
    base = {
        "key": row.get("key"),
        "file": row.get("file"),
        "page": row.get("page"),
        "part": row.get("part"),
        "rear_score": row.get("rear_score"),
        "front_score": row.get("front_score"),
        "seed_similarity": row.get("seed_similarity"),
        "candidate_reasons": row.get("candidate_reasons"),
    }
    image = None
    try:
        image = render_candidate(row, args.output_render_side)
        if min(image.size) < 32 or max(image.size) / max(1, min(image.size)) > 20:
            base.update(
                {
                    "decision": "rejected",
                    "side": "other",
                    "vision_confidence": 0.0,
                    "prefilter_reject": "extreme aspect ratio or too-small render",
                }
            )
            return base
        result = ask_vision(image, args)
        category = result.get("category")
        side = {
            "rear_licence": "rear",
            "front_licence": "front",
            "mixed_licences": "mixed",
            "not_licence": "other",
        }[str(category)]
        confidence = float(result.get("confidence") or 0)
        has_card = result.get("has_visible_card") is True
        portrait = result.get("portrait_visible") is True
        rear_text = result.get("rear_text_visible") is True
        bbox = valid_bbox(result.get("rear_bbox"))
        plausible_rear = (
            category == "rear_licence"
            or (category == "mixed_licences" and bbox is not None)
        )
        decision = "rejected"
        if plausible_rear and has_card and rear_text and (not portrait or category == "mixed_licences"):
            # A mixed page can legitimately show a portrait on the front and a
            # distinct rear card in the same scan.  The rear bbox/text are the
            # evidence for this occurrence; do not discard it merely because
            # the page also contains a front-side portrait.
            decision = "confirmed" if confidence >= args.min_vision_confidence else "review"
        elif plausible_rear and has_card and confidence >= args.min_vision_confidence:
            # Keep an uncertain/obscured but real card for manual review rather than silently losing it.
            decision = "review"
        evidence = normalise_evidence(result.get("evidence"))
        base.update(
            {
                "decision": decision,
                "side": side,
                "category": category,
                "has_visible_card": has_card,
                "portrait_visible": portrait,
                "rear_text_visible": rear_text,
                "vision_confidence": round(confidence, 6),
                "rear_bbox": bbox,
                "front_bbox": valid_bbox(result.get("front_bbox")),
                "evidence": evidence,
            }
        )
        if decision in {"confirmed", "review"}:
            stem = output_stem(row)
            page_path = args.out / "pages" / f"{stem}.jpg"
            card_path = args.out / "cards" / f"{stem}.jpg"
            page_path.parent.mkdir(parents=True, exist_ok=True)
            card_path.parent.mkdir(parents=True, exist_ok=True)
            image.save(page_path, "JPEG", quality=93, optimize=True)
            card = crop_bbox(image, bbox) if bbox else image.copy()
            card.save(card_path, "JPEG", quality=95, optimize=True)
            base["page_image"] = str(page_path)
            base["card_image"] = str(card_path)
        return base
    except Exception as exc:  # noqa: BLE001
        base.update({"decision": "error", "error": f"{type(exc).__name__}: {exc}"[:300]})
        return base
    finally:
        if image is not None:
            image.close()


def verify(args: argparse.Namespace, candidates_path: Path) -> Path:
    candidates = list(load_jsonl(candidates_path))
    verified_path = args.work / "verified.jsonl"
    if args.force:
        verified_path.unlink(missing_ok=True)
        for name in ("cards", "pages", "unique_cards"):
            directory = args.out / name
            if directory.exists():
                for old in directory.iterdir():
                    if old.is_file():
                        old.unlink()
    existing_verified = list(load_jsonl(verified_path))
    done = {
        str(r.get("key"))
        for r in existing_verified
        if r.get("key")
        and r.get("decision") != "error"
        and not (args.retry_review and r.get("decision") == "review")
    }
    todo = [row for row in candidates if str(row.get("key")) not in done]
    lock = threading.Lock()
    counts = {"confirmed": 0, "review": 0, "rejected": 0, "error": 0}
    started = time.time()
    log(f"Local vision verification: {len(todo):,} pending candidates ({len(done):,} already checked)")

    def emit(row: dict) -> None:
        with lock:
            write_jsonl(verified_path, row)
            decision = str(row.get("decision") or "error")
            counts[decision] = counts.get(decision, 0) + 1
            total = sum(counts.values())
            if total % 25 == 0 or total == len(todo):
                elapsed = max(0.001, time.time() - started)
                log(
                    f"  {total}/{len(todo)} checked; confirmed={counts['confirmed']} review={counts['review']} "
                    f"rejected={counts['rejected']} errors={counts['error']} ({total / elapsed:.1f}/s)"
                )

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = [pool.submit(verify_candidate, row, args) for row in todo]
        for future in as_completed(futures):
            emit(future.result())
    # Retried errors are appended; keep only the latest decision for each page key.
    latest: Dict[str, dict] = {}
    for row in load_jsonl(verified_path):
        if row.get("key"):
            latest[str(row["key"])] = row
    rewrite_jsonl(verified_path, latest.values())
    log(f"Vision verification complete: {counts}")
    return verified_path


def image_fingerprint(image: Image.Image) -> str:
    """Stable near-exact fingerprint; avoids merging different licence cards by layout alone."""
    sample = image.convert("RGB").resize((64, 64), Image.Resampling.LANCZOS)
    # Pillow's get_flattened_data() returns RGB tuples, while getdata() returns
    # an ImagingCore iterator. tobytes() is stable across both and avoids the
    # old tuple/int arithmetic bug that silently produced zero representatives.
    quantized = bytes((channel // 16) * 16 for channel in sample.tobytes())
    return hashlib.sha256(quantized).hexdigest()


def finalise(args: argparse.Namespace, scores_path: Path, candidates_path: Path, verified_path: Path) -> None:
    all_scores = list(load_jsonl(scores_path))
    all_candidates = list(load_jsonl(candidates_path))
    verified = list(load_jsonl(verified_path))
    confirmed = [row for row in verified if row.get("decision") == "confirmed"]
    confirmed.sort(key=lambda row: (str(row.get("file")).lower(), int(row.get("page") or 0), str(row.get("part") or "")))
    rewrite_jsonl(args.out / "index.jsonl", confirmed)

    unique_dir = args.out / "unique_cards"
    if unique_dir.exists():
        for old in unique_dir.iterdir():
            if old.is_file():
                old.unlink()
    unique_dir.mkdir(parents=True, exist_ok=True)
    representatives: Dict[str, Path] = {}
    unique_count = 0
    duplicate_count = 0
    for row in confirmed:
        card_path = Path(str(row.get("card_image") or ""))
        row["duplicate_of"] = None
        if not card_path.is_file():
            continue
        try:
            with Image.open(card_path) as opened:
                fingerprint = image_fingerprint(opened)
        except Exception:
            continue
        match = representatives.get(fingerprint)
        if match is not None:
            row["duplicate_of"] = str(match)
            duplicate_count += 1
            continue
        unique_count += 1
        destination = unique_dir / f"unique_{unique_count:04d}__{card_path.name}"
        destination.write_bytes(card_path.read_bytes())
        representatives[fingerprint] = destination
        row["duplicate_of"] = None

    rewrite_jsonl(args.out / "index.jsonl", confirmed)
    with (args.out / "summary.csv").open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(
            fh,
            fieldnames=[
                "file",
                "page",
                "part",
                "side",
                "vision_confidence",
                "rear_score",
                "front_score",
                "seed_similarity",
                "candidate_reasons",
                "page_image",
                "card_image",
                "duplicate_of",
            ],
        )
        writer.writeheader()
        for row in confirmed:
            writer.writerow({key: row.get(key) for key in writer.fieldnames})

    scored = [row for row in all_scores if not row.get("error")]
    report = {
        "created": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "privacy": "CLIP and verification model are local; source pages were not uploaded",
        "exemplar": str(args.exemplar),
        "clip_model": args.clip_model,
        "vision_endpoint": args.vision_url,
        "vision_model": args.vision_model,
        "files_in_list": len(load_paths(args.list)),
        "pages_scored": len(scored),
        "page_errors": len(all_scores) - len(scored),
        "candidate_pages": len(all_candidates),
        "confirmed_rear_pages": len(confirmed),
        "unique_rear_cards": unique_count,
        "duplicate_occurrences": duplicate_count,
        "review_pages": sum(row.get("decision") == "review" for row in verified),
        "rejected_pages": sum(row.get("decision") == "rejected" for row in verified),
        "verification_errors": sum(row.get("decision") == "error" for row in verified),
        "thresholds": {
            "min_rear_score": args.min_rear_score,
            "soft_rear_score": args.soft_rear_score,
            "rear_front_margin": args.rear_front_margin,
            "min_seed_similarity": args.min_seed_similarity,
            "min_vision_confidence": args.min_vision_confidence,
            "dedupe": "64x64_rgb_quantized_sha256",
        },
    }
    (args.out / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (args.out / "README.txt").write_text(
        "PRIVATE IDENTITY DOCUMENTS\n\n"
        "cards/ and pages/ contain rear sides of driver licences. unique_cards/ contains "
        "de-duplicated representatives. index.jsonl maps every confirmed source page to its output.\n",
        encoding="utf-8",
    )
    log(
        f"Done: {len(confirmed)} confirmed rear pages, {unique_count} unique cards, "
        f"{duplicate_count} duplicate occurrences; report={args.out / 'report.json'}"
    )


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", type=Path, default=Path(LIST_DEFAULT), help="one source file path per line")
    parser.add_argument("--extract", type=Path, default=Path(EXTRACT_DEFAULT), help="LlamaParse result JSONL used only as a safety hint")
    parser.add_argument("--out", type=Path, default=Path(OUT_DEFAULT), help="verified rear-licence corpus")
    parser.add_argument("--work", type=Path, default=Path(WORK_DEFAULT), help="resumable scan records")
    parser.add_argument("--exemplar", type=Path, default=Path(EXEMPLAR_DEFAULT), help="visually identified rear licence exemplar")
    parser.add_argument("--clip-model", default=CLIP_MODEL_DEFAULT)
    parser.add_argument("--download-model", action="store_true", help="allow Hugging Face model download if not cached")
    parser.add_argument("--render-side", type=int, default=640, help="long side used for CLIP page renders")
    parser.add_argument("--output-render-side", type=int, default=1800, help="long side used for saved/verified pages")
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--limit", type=int, default=0, help="only scan the first N list files (testing)")
    parser.add_argument("--min-rear-score", type=float, default=0.45)
    parser.add_argument("--soft-rear-score", type=float, default=0.18)
    parser.add_argument("--rear-front-margin", type=float, default=1.15)
    parser.add_argument("--min-seed-similarity", type=float, default=0.82)
    parser.add_argument("--vision-url", default=VISION_URL_DEFAULT)
    parser.add_argument("--vision-model", default=VISION_MODEL_DEFAULT)
    parser.add_argument("--vision-timeout", type=float, default=180.0)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--min-vision-confidence", type=float, default=0.75)
    parser.add_argument("--force", action="store_true", help="rescan CLIP and rerun local vision verification")
    parser.add_argument("--clip-only", action="store_true", help="score pages and write candidates without VLM verification")
    parser.add_argument("--verify-only", action="store_true", help="resume verification from existing work files; skip CLIP")
    parser.add_argument("--retry-review", action="store_true", help="recheck existing review rows when resuming verification")
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    args.list = args.list.resolve()
    args.extract = args.extract.resolve()
    args.out = args.out.resolve()
    args.work = args.work.resolve()
    args.exemplar = args.exemplar.resolve()
    if not args.list.is_file():
        raise SystemExit(f"list file not found: {args.list}")
    if not args.exemplar.is_file():
        raise SystemExit(f"rear-licence exemplar not found: {args.exemplar}")
    args.out.mkdir(parents=True, exist_ok=True)
    args.work.mkdir(parents=True, exist_ok=True)
    if args.verify_only:
        scores_path = args.work / "clip_scores.jsonl"
        candidates_path = args.work / "candidates.jsonl"
        if not scores_path.is_file() or not candidates_path.is_file():
            raise SystemExit("--verify-only requires existing clip_scores.jsonl and candidates.jsonl in the work directory")
        verified_path = verify(args, candidates_path)
        finalise(args, scores_path, candidates_path, verified_path)
        return 0
    paths = load_paths(args.list, args.limit)
    if not paths:
        raise SystemExit("source list is empty")
    hints = licence_hints(args.extract) if args.extract.is_file() else {}
    log(f"Loaded {len(paths):,} source files and {len(hints):,} LlamaParse licence-related hints")
    scores_path = clip_scan(args, paths)
    candidates_path = select_candidates(args, scores_path, hints)
    if args.clip_only:
        return 0
    verified_path = verify(args, candidates_path)
    finalise(args, scores_path, candidates_path, verified_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
