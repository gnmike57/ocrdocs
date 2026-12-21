#!/usr/bin/env python3
"""Detect the driver-licence CARD number on rear-card crops (top-right CARD NO.).

The card number is printed small on the back of Australian licences, most
prominently at the TOP RIGHT of Victorian cards (``CARD NO. <number>``).
Full-card OCR and OSD orientation routinely miss it because the crop is
sideways/upside-down and the text is tiny. This script:

  1. auto-orients the card by OCR-scoring all four rotations (Tesseract),
     instead of relying on Tesseract OSD (which returns no orientation on
     many phone photos);
  2. builds a readable full-card view and a zoomed TOP-RIGHT crop where
     ``CARD NO.`` lives, both grayscale/autocontrast and upscaled;
  3. asks an OpenAI-compatible vision model (first pass: full card + top-right
     crop) and, by default, a second independent pass (crop first, alternate
     prompt) that must agree on the exact card number;
  4. validates the shape with ``backfill_licence_card.is_format_valid`` and
     rejects dates and numbers equal to the holder's licence number;
  5. only fills a missing ``extractedFields.cardNumber`` in the private
     sidecar (never overwrites an existing different value). Dry-run by default;
     ``--apply`` writes a timestamped backup then replaces ``index.jsonl``
     atomically.

The model call is routed through the operator's local hub by default
(``http://127.0.0.1:9000/v1/chat/completions``, model aliases ``deepfrost`` /
``NOCREDIT`` / ``SMART:GLM>FLASH>V2L``). On that hub, non-``deepseek-ai/``
fallback answers drop the images, so ``--accept-model-prefix deepseek-ai/``
is supported to reject them. Prints aggregate counts only -- never values,
ids, filenames or names.
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from PIL import Image, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backfill_licence_card import is_format_valid, licence_key  # noqa: E402

DEFAULT_ENDPOINT = os.environ.get(
    "OCR_VISION_ENDPOINT", "http://127.0.0.1:9000/v1/chat/completions"
)
DEFAULT_MODELS = (
    os.environ.get("OCR_VISION_MODELS")
    or "deepfrost,NOCREDIT,SMART:GLM>FLASH>V2L"
)
# Words that confirm a rotation is upright for a rear Australian licence.
ORIENT_KEYWORDS = (
    "LICENCE",
    "CARD",
    "DRIVING",
    "CONDITIONS",
    "EXPIRY",
    "VICTORIA",
    "VICROADS",
    "DRIVER",
    "VALID",
    "DATE",
    "BIRTH",
    "ADDRESS",
    "STATE",
)

PROMPT_FULL_FIRST = """This is the BACK of an Australian driver licence card, rotated upright.
Image 1 is the whole card; Image 2 is a zoomed TOP-RIGHT crop where many cards
(especially Victorian cards) print "CARD NO. XXXXXXX".
Read the licence CARD NUMBER printed on the card, not the driver licence
number and not any date. Look for labels like CARD NO. / CARD NUMBER / CARD # /
Licence Card Number. Read the characters left to right; never invent digits.
Reply with ONLY JSON:
{"card_number": "" or the alphanumeric card number,
 "is_single_licence_card": true|false,
 "confidence": 0.0,
 "note": "short"}"""

PROMPT_CROP_FIRST = """This is the BACK of an Australian driver licence card, rotated upright.
Image 1 is the zoomed top-right region; Image 2 is the whole card.
Transcribe the driver licence CARD NUMBER printed on the card (labels vary:
CARD NO. / CARD NUMBER / LICENCE CARD NUMBER / CARD #). It is often printed at
the TOP RIGHT beside 'CARD NO.'. Read each character carefully left to right.
Do not report the driver licence number or any date.
Reply with ONLY JSON:
{"card_number": "" or the alphanumeric card number,
 "is_single_licence_card": true|false,
 "confidence": 0.0,
 "note": "short"}
If no card number is printed or legible, use ""."""


def canonical_card(value: object) -> str:
    return re.sub(r"[^A-Za-z0-9]", "", str(value or "")).upper()


def score_ocr_text(text: str) -> int:
    """Heuristic upright-orientation score for a licence back."""
    if not text:
        return 0
    upper = text.upper()
    alnum = sum(1 for ch in text if ch.isalnum())
    keywords = sum(1 for word in ORIENT_KEYWORDS if word in upper)
    return alnum + 30 * keywords


def _tesseract_text(image: Image.Image, psm: str = "6", timeout: int = 25) -> str:
    try:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            tmp = fh.name
        try:
            image.save(tmp, "PNG")
            out = subprocess.run(
                ["tesseract", tmp, "stdout", "--psm", psm],
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            return out.stdout or ""
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    except Exception:
        return ""


def choose_upright_angle(image: Image.Image, ocr=_tesseract_text) -> tuple[int, dict[int, int]]:
    """Pick the clockwise rotation (0/90/180/270) giving the best OCR score."""
    preview = image.copy()
    preview.thumbnail((900, 900))
    scores: dict[int, int] = {}
    for angle in (0, 90, 180, 270):
        rotated = preview.rotate(-angle, expand=True) if angle else preview
        scores[angle] = score_ocr_text(ocr(rotated, "6"))
    best = max((0, 90, 180, 270), key=lambda a: (scores.get(a, 0), -a))
    return best, scores


def prepare_views(card_path: Path, ocr=_tesseract_text) -> dict:
    """Return upright full-card and top-right crop data URLs + chosen angle."""
    base = ImageOps.exif_transpose(Image.open(card_path)).convert("RGB")
    angle, scores = choose_upright_angle(base, ocr=ocr)
    upright = base.rotate(-angle, expand=True) if angle else base
    gray = ImageOps.autocontrast(upright.convert("L"))
    rgb = Image.merge("RGB", (gray, gray, gray))
    full = rgb.copy()
    full.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
    w, h = full.size
    # Where Victorian cards print "CARD NO. XXXXXXX": top-right block.
    top_right = full.crop((int(w * 0.42), 0, w, max(1, int(h * 0.50))))
    top_right = top_right.resize(
        (max(1, top_right.width * 2), max(1, top_right.height * 2)),
        Image.Resampling.LANCZOS,
    )
    if top_right.width > 1400:
        top_right.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
    return {
        "angle": angle,
        "scores": scores,
        "full_url": image_data_url(full),
        "topright_url": image_data_url(top_right),
    }


def image_data_url(img: Image.Image) -> str:
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def parse_vision_json(content: str) -> dict | None:
    s = (content or "").strip()
    s = re.sub(r"^```(?:json)?\s*", "", s)
    s = re.sub(r"\s*```$", "", s)
    try:
        obj = json.loads(s)
        return obj if isinstance(obj, dict) else None
    except Exception:
        pass
    match = re.search(r"\{.*\}", s, flags=re.S)
    if not match:
        return None
    try:
        obj = json.loads(match.group(0))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def build_vision_body(
    model: str,
    images: list[str],
    prompt: str,
    max_tokens: int = 300,
) -> dict:
    content: list[dict] = [{"type": "text", "text": prompt}]
    for url in images:
        content.append({"type": "image_url", "image_url": {"url": url}})
    return {
        "model": model,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": max_tokens,
        "temperature": 0,
    }


def call_vision(
    endpoint: str,
    models: list[str],
    images: list[str],
    prompt: str,
    timeout: int = 150,
    api_key: str = "",
    accept_model_prefix: str = "",
    attempts_per_model: int = 2,
) -> tuple[str, dict | None, list[dict]]:
    """Call an OpenAI-compatible vision endpoint cycling models on bad answers.

    Returns ``(used_model, parsed_json_or_None, errors)``.
    """
    errors: list[dict] = []
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    for attempt in range(max(1, len(models)) * max(1, attempts_per_model)):
        model = models[attempt % len(models)]
        body = build_vision_body(model, images, prompt)
        req = urllib.request.Request(
            endpoint, json.dumps(body).encode("utf-8"), headers
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.load(resp)
        except Exception as exc:  # network / HTTP error
            errors.append({"requested": model, "error": f"{type(exc).__name__}: {str(exc)[:100]}"})
            time.sleep(1.5 + attempt)
            continue
        used = str(data.get("model") or "")
        msg = (data.get("choices") or [{}])[0].get("message") or {}
        parsed = parse_vision_json(str(msg.get("content") or ""))
        if parsed is None:
            errors.append({"requested": model, "model": used, "error": "invalid_json"})
            time.sleep(1.0 + attempt)
            continue
        if accept_model_prefix and not used.startswith(accept_model_prefix):
            errors.append({"requested": model, "model": used, "error": "model_prefix_rejected"})
            time.sleep(1.0 + attempt)
            continue
        return used, parsed, errors
    return "", None, errors


def validate_card_candidate(
    parsed: dict | None,
    evidence: dict,
    min_confidence: float = 0.6,
    allow_multi_card: bool = False,
    known_licence_keys: set[str] | None = None,
) -> tuple[str, str]:
    """Return ``(card_number, reject_reason)``; card_number is '' on reject."""
    if not isinstance(parsed, dict):
        return "", "no_json"
    raw = canonical_card(parsed.get("card_number"))
    if not raw:
        return "", "no_card_number"
    if not is_format_valid(raw):
        return "", "format_invalid"
    if not allow_multi_card and not parsed.get("is_single_licence_card"):
        return "", "not_single_card"
    try:
        confidence = float(parsed.get("confidence") or 0.0)
    except (TypeError, ValueError):
        confidence = 0.0
    if confidence < min_confidence:
        return "", "low_confidence"
    guard: set[str] = set()
    if isinstance(evidence, dict):
        if evidence.get("licenceNumber"):
            key = licence_key(str(evidence["licenceNumber"]))
            if key:
                guard.add(key)
    if known_licence_keys:
        guard |= {k for k in known_licence_keys if k}
    card_key = licence_key(raw)
    if card_key and card_key in guard:
        return "", "equals_licence_number"
    return raw, ""


def detect_card(
    card_path: Path,
    endpoint: str,
    models: list[str],
    evidence: dict,
    timeout: int = 150,
    api_key: str = "",
    accept_model_prefix: str = "",
    min_confidence: float = 0.6,
    verify: bool = True,
    allow_multi_card: bool = False,
    known_licence_keys: set[str] | None = None,
    ocr=_tesseract_text,
) -> dict:
    """Run one-pass detection + optional independent verification on one card."""
    try:
        views = prepare_views(card_path, ocr=ocr)
    except Exception as exc:
        return {"ok": False, "reason": f"image_error:{type(exc).__name__}"}
    used1, parsed1, errs1 = call_vision(
        endpoint,
        models,
        [views["full_url"], views["topright_url"]],
        PROMPT_FULL_FIRST,
        timeout=timeout,
        api_key=api_key,
        accept_model_prefix=accept_model_prefix,
    )
    card1, reject1 = validate_card_candidate(
        parsed1,
        evidence,
        min_confidence=min_confidence,
        allow_multi_card=allow_multi_card,
        known_licence_keys=known_licence_keys,
    )
    if not card1:
        return {
            "ok": False,
            "reason": reject1,
            "angle": views["angle"],
            "model": used1,
            "confidence": (parsed1 or {}).get("confidence"),
            "errors": errs1,
        }
    result = {
        "ok": True,
        "card_number": card1,
        "angle": views["angle"],
        "model": used1,
        "confidence": parsed1.get("confidence"),
        "is_single_card": bool(parsed1.get("is_single_licence_card")),
        "verified": not verify,
        "errors": errs1,
    }
    if verify:
        used2, parsed2, errs2 = call_vision(
            endpoint,
            models,
            [views["topright_url"], views["full_url"]],
            PROMPT_CROP_FIRST,
            timeout=timeout,
            api_key=api_key,
            accept_model_prefix=accept_model_prefix,
        )
        card2, reject2 = validate_card_candidate(
            parsed2,
            evidence,
            min_confidence=min_confidence,
            allow_multi_card=allow_multi_card,
            known_licence_keys=known_licence_keys,
        )
        if not card2:
            result.update({"ok": False, "reason": f"verify_{reject2}", "errors": errs1 + errs2})
        elif card2 != card1:
            result.update({"ok": False, "reason": "verify_disagree", "errors": errs1 + errs2})
        else:
            result.update({"verified": True, "verify_model": used2, "errors": errs1 + errs2})
    return result


def load_known_licence_keys(db_path: str) -> dict[str, set[str]]:
    """Map document id -> licence-number keys from latest extractions (guard)."""
    out: dict[str, set[str]] = {}
    if not db_path:
        return out
    path = Path(db_path)
    if not path.is_file():
        return out
    import sqlite3

    try:
        conn = sqlite3.connect(f"file:{path.resolve().as_posix()}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                "SELECT d.id, f.field_name, f.field_value, f.corrected_value "
                "FROM documents d JOIN fields f ON f.extraction_id = d.latest_extraction_id "
                "WHERE f.field_name IN (?, ?)",
                ("Driver\u2019s Licence Details", "Driver's Licence Details"),
            ).fetchall()
        finally:
            conn.close()
    except Exception:
        return out
    for doc_id, _name, value, corrected in rows:
        raw = str(corrected if corrected is not None else value or "").strip()
        if not raw:
            continue
        keys = out.setdefault(str(doc_id), set())
        for part in re.split(r"[;,/|\r\n]+", raw):
            key = licence_key(part)
            if key and len(key) >= 4 and any(ch.isdigit() for ch in key):
                keys.add(key)
    return out


def apply_decisions(
    index_path: Path,
    rows: list[dict],
    decisions: dict[str, dict],
    apply: bool = False,
    overwrite_verified: bool = False,
) -> tuple[dict, int]:
    """Apply verified card numbers to sidecar rows.

    Missing values are filled. Existing different values are preserved unless
    ``overwrite_verified`` is True and the decision is a verified two-pass
    reading (used only after a backed-up, audited correction run).
    """
    stats: Counter[str] = Counter()
    updated = 0
    for row in rows:
        key = str(row.get("occurrenceKey") or "")
        existing = row.get("extractedFields")
        if not isinstance(existing, dict):
            existing = {}
        existing_card = canonical_card(existing.get("cardNumber"))
        decision = decisions.get(key) or {}
        if existing_card:
            stats["existing_card"] += 1
            card = canonical_card(decision.get("card_number"))
            if card == existing_card:
                stats["existing_agree"] += 1
            elif card:
                stats["existing_disagree"] += 1
                if (
                    overwrite_verified
                    and decision.get("ok")
                    and decision.get("verified")
                    and is_format_valid(card)
                ):
                    existing["cardNumber"] = card
                    row["extractedFields"] = existing
                    updated += 1
                    stats["card_corrected"] += 1
            continue
        if not decision.get("ok") or not decision.get("verified"):
            stats["not_accepted"] += 1
            if decision.get("reason"):
                stats[f"reject:{decision['reason']}"] += 1
            continue
        card = canonical_card(decision.get("card_number"))
        if not is_format_valid(card):
            stats["format_invalid"] += 1
            continue
        existing["cardNumber"] = card
        row["extractedFields"] = existing
        updated += 1
        stats["card_added"] += 1
    if apply and updated:
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        backup = index_path.with_name(f"index.jsonl.bak-{stamp}")
        shutil.copy2(index_path, backup)
        tmp = index_path.with_suffix(".jsonl.tmp")
        tmp.write_text(
            "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows),
            encoding="utf-8",
            newline="\n",
        )
        os.replace(tmp, index_path)
    return dict(stats), updated


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--sidecar",
        default="/home/flak3dd/ocrdocs/data/rear_licences",
        help="rear-licences sidecar directory containing index.jsonl",
    )
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    parser.add_argument("--models", default=DEFAULT_MODELS, help="comma-separated model aliases")
    parser.add_argument("--api-key", default=os.environ.get("OCR_VISION_API_KEY", ""))
    parser.add_argument(
        "--accept-model-prefix",
        default=os.environ.get("OCR_VISION_ACCEPT_MODEL_PREFIX", ""),
        help="only accept answers whose returned model starts with this (e.g. deepseek-ai/)",
    )
    parser.add_argument("--db", default="", help="OCRDocs DB (read-only) licence-number guard")
    parser.add_argument("--timeout", type=int, default=150)
    parser.add_argument("--min-confidence", type=float, default=0.6)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--include-existing", action="store_true", help="re-check rows that already have a cardNumber (never overwritten)")
    parser.add_argument("--no-verify", action="store_true", help="skip the independent second pass")
    parser.add_argument("--allow-multi-card", action="store_true")
    parser.add_argument(
        "--overwrite-verified",
        action="store_true",
        help="replace an existing differing cardNumber only when two verified passes agree",
    )
    parser.add_argument("--cache", default="", help="optional JSON cache of decisions (resume/apply offline)")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    root = Path(args.sidecar)
    index = root / "index.jsonl"
    if not index.is_file():
        raise SystemExit("index.jsonl not found")
    rows = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines() if line.strip()]
    if args.limit and args.limit > 0:
        rows = rows[: args.limit]
    models = [m.strip() for m in args.models.split(",") if m.strip()]

    decisions: dict[str, dict] = {}
    cache_path = Path(args.cache) if args.cache else None
    if cache_path and cache_path.is_file():
        try:
            decisions = json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:
            decisions = {}

    doc_licences = load_known_licence_keys(args.db)
    todo: list[dict] = []
    for row in rows:
        key = str(row.get("occurrenceKey") or "")
        existing = row.get("extractedFields") if isinstance(row.get("extractedFields"), dict) else {}
        if existing.get("cardNumber") and not args.include_existing:
            continue
        if decisions.get(key, {}).get("ok") and decisions.get(key, {}).get("verified", False):
            continue
        card = root / str(row.get("cardAsset") or "")
        if not card.is_file():
            decisions[key] = {"ok": False, "reason": "missing_card"}
            continue
        todo.append(row)

    started = time.time()
    lock = None
    if todo:
        import threading

        lock = threading.Lock()

        def work(row: dict) -> tuple[str, dict]:
            key = str(row.get("occurrenceKey") or "")
            evidence = row.get("extractedFields") if isinstance(row.get("extractedFields"), dict) else {}
            known = doc_licences.get(str(row.get("documentId") or ""), set())
            result = detect_card(
                root / str(row.get("cardAsset") or ""),
                args.endpoint,
                models,
                evidence,
                timeout=args.timeout,
                api_key=args.api_key,
                accept_model_prefix=args.accept_model_prefix,
                min_confidence=args.min_confidence,
                verify=not args.no_verify,
                allow_multi_card=args.allow_multi_card,
                known_licence_keys=known,
            )
            return key, result

        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futures = {pool.submit(work, row): row for row in todo}
            done = 0
            for fut in as_completed(futures):
                row = futures[fut]
                key = str(row.get("occurrenceKey") or "")
                try:
                    _, result = fut.result()
                except Exception as exc:
                    result = {"ok": False, "reason": f"worker_error:{type(exc).__name__}"}
                with lock:
                    decisions[key] = result
                    done += 1
                    if cache_path and (done % 5 == 0 or done == len(todo)):
                        cache_path.write_text(json.dumps(decisions, ensure_ascii=False), encoding="utf-8")
                    if done % 5 == 0 or done == len(todo):
                        ok = sum(1 for d in decisions.values() if d.get("ok") and d.get("verified"))
                        print(f"progress {done}/{len(todo)} verified_ok={ok}", flush=True)

    if cache_path:
        cache_path.write_text(json.dumps(decisions, ensure_ascii=False), encoding="utf-8")

    stats, updated = apply_decisions(
        index, rows, decisions, apply=args.apply, overwrite_verified=args.overwrite_verified
    )
    report = {
        "mode": "apply" if args.apply else "dry-run",
        "rows": len(rows),
        "todo": len(todo),
        "rows_updated": updated,
        "elapsed_s": round(time.time() - started, 1),
        **stats,
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
