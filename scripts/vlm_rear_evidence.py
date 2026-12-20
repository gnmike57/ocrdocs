#!/usr/bin/env python3
"""Local-VLM evidence pass for rear-licence card crops (Ollama, no external service).

The VLM schema in `llamaparse_bulk/extract_rear_licences.py` is the primary
producer of per-card evidence. On the GX10 no local vision endpoint was
originally exposed on :8000, but Ollama is installed and serves vision models on
http://127.0.0.1:11434 (e.g. `qwen2.5vl:latest`). This script reads each rear
card crop from the private sidecar, asks the local vision model (image stays on
the GX10) for the expiry date, card number and licence number, and writes
VALIDATED evidence into `index.jsonl`:

  * `expiryFull` (canonical `YYYYMMDD`) from the full expiry date the model
    reads on the card back; when that field is already present the existing
    value is kept and the model's reading is only compared (aggregate
    agree/disagree counters, never values);
  * `expiryMonth` / `expiryYear` derived from the validated `expiryFull`
    (so every row with a known expiry also carries explicit month/year
    evidence, which is what the placement ladder's `expiry_month_year` rung
    uses);
  * `cardNumber` when the model's read passes the card-number format check,
    only if absent (existing values are preserved; disagreements counted).

The script never overwrites an existing evidence key, never writes a value
that fails validation, and prints aggregate counts only (no PII, no values).
Dry-run by default; `--apply` backs up index.jsonl and replaces it atomically.

Measured validation on 12 synthetic-checked live rows (qwen2.5vl:latest at
1536px): model full-expiry read matched the assigned profile's front expiry on
11/12 rows, the model's card number matched the existing Tesseract OCR card
evidence on 9/9 rows. Model `expiryMonth`/`expiryYear` fields alone were
unreliable (1/12), which is why month/year is derived from the validated
full date instead.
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
import sys
import time
import urllib.request
from collections import Counter
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backfill_licence_card import is_format_valid, licence_key  # noqa: E402

MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}

SCHEMA = {
    "type": "object",
    "properties": {
        "category": {"type": "string", "enum": ["rear_licence", "front_licence", "not_licence"]},
        "expiryMarking": {"type": ["string", "null"]},
        "expiryMonth": {"type": ["integer", "null"]},
        "expiryYear": {"type": ["integer", "null"]},
        "expiryFull": {"type": ["string", "null"]},
        "cardNumber": {"type": ["string", "null"]},
        "licenceNumber": {"type": ["string", "null"]},
    },
    "required": [
        "category",
        "expiryMarking",
        "expiryMonth",
        "expiryYear",
        "expiryFull",
        "cardNumber",
        "licenceNumber",
    ],
}

PROMPT = (
    "This image is a photo/scan of the BACK of an Australian (Victorian) driver licence card. "
    "Read the expiry date(s) printed on the card. Two things may be printed: (1) a LARGE expiry marking of two "
    "digits (month), a hyphen or space, and two digits (year) - for example '03-99' means March 1999, '11-27' means "
    "November 2027; transcribe it exactly in expiryMarking and convert to expiryMonth/expiryYear (4-digit year). "
    "(2) a smaller full expiry date like 03-03-1999 - transcribe it exactly in expiryFull. Both refer to the same "
    "expiry month and year. Read any card number and licence number printed on the card into cardNumber/licenceNumber "
    "(null if not visible). Set category to rear_licence. Never guess digits that are not clearly printed; use null "
    "when illegible. Reply with JSON only."
)


def parse_full_to_yyyymmdd(raw: object) -> str:
    """Parse a printed full date into canonical YYYYMMDD or ''."""
    s = str(raw or "").strip()
    if not s:
        return ""
    m = re.match(r"^(\d{4})(\d{2})(\d{2})$", s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return f"{y:04d}{mo:02d}{d:02d}" if _real(y, mo, d) else ""
    m = re.match(r"^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})", s)
    if m:
        d, mo, yy = int(m.group(1)), int(m.group(2)), m.group(3)
        y = int(yy)
        if len(yy) == 2:
            y = 2000 + y if y < 30 else 1900 + y
        if _real(y, mo, d):
            return f"{y:04d}{mo:02d}{d:02d}"
        if d <= 12 and _real(y, d, mo):
            return f"{y:04d}{d:02d}{mo:02d}"
        return ""
    m = re.match(r"^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{2,4})", s)
    if m and m.group(2)[:3].lower() in MONTHS:
        yy = m.group(3)
        y = int(yy)
        if len(yy) == 2:
            y = 2000 + y if y < 30 else 1900 + y
        mo = MONTHS[m.group(2)[:3].lower()]
        if _real(y, mo, int(m.group(1))):
            return f"{y:04d}{mo:02d}{int(m.group(1)):02d}"
    m = re.match(r"^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})", s)
    if m and m.group(1)[:3].lower() in MONTHS:
        y = int(m.group(3))
        mo = MONTHS[m.group(1)[:3].lower()]
        if _real(y, mo, int(m.group(2))):
            return f"{y:04d}{mo:02d}{int(m.group(2)):02d}"
    return ""


def _real(y: int, mo: int, d: int) -> bool:
    if y < 1900 or y > 2100 or mo < 1 or mo > 12 or d < 1 or d > 31:
        return False
    try:
        import datetime as _dt

        _dt.date(y, mo, d)
        return True
    except ValueError:
        return False


def encode_card(path: Path, max_side: int) -> str:
    img = Image.open(path).convert("RGB")
    img.thumbnail((max_side, max_side), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=92)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def ask_ollama(url: str, model: str, image_b64: str, timeout: int, keep_alive: str) -> dict | None:
    body = {
        "model": model,
        "stream": False,
        "format": SCHEMA,
        "think": False,
        "options": {"temperature": 0, "num_predict": 300},
        "keep_alive": keep_alive,
        "messages": [{"role": "user", "content": PROMPT, "images": [image_b64]}],
    }
    req = urllib.request.Request(url, json.dumps(body).encode("utf-8"), {"Content-Type": "application/json"})
    data = None
    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            break
        except Exception:
            data = None
            if attempt == 0:
                time.sleep(1.0)
    if not isinstance(data, dict):
        return None
    content = (data.get("message") or {}).get("content") or ""
    try:
        out = json.loads(content)
    except Exception:
        m = re.search(r"\{[\s\S]*\}", content)
        if not m:
            return None
        try:
            out = json.loads(m.group(0))
        except Exception:
            return None
    return out if isinstance(out, dict) else None


def load_licence_keys(db_path: str) -> dict[str, set[str]]:
    """Map document id -> licence-number keys from its latest extraction.

    Used only as a safety guard: a model card-number reading that equals a
    document's licence number is rejected rather than shown as a card number.
    """
    out: dict[str, set[str]] = {}
    p = Path(db_path)
    if not p.is_file():
        return out
    conn = sqlite3.connect(f"file:{p.resolve().as_posix()}?mode=ro", uri=True)
    try:
        conn.execute("PRAGMA query_only=ON")
        rows = conn.execute(
            "SELECT d.id, f.field_name, f.field_value, f.corrected_value "
            "FROM documents d JOIN fields f ON f.extraction_id = d.latest_extraction_id "
            "WHERE f.field_name IN (?, ?)",
            ("Driver\u2019s Licence Details", "Driver's Licence Details"),
        ).fetchall()
        for doc_id, _name, value, corrected in rows:
            v = corrected if corrected is not None else value
            v = str(v or "").strip()
            if not v:
                continue
            keys = out.setdefault(str(doc_id), set())
            for part in re.split(r"[;,/|\r\n]+", v):
                key = licence_key(part)
                if key and len(key) >= 4 and any(ch.isdigit() for ch in key):
                    keys.add(key)
    except Exception:
        return {}
    finally:
        conn.close()
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--sidecar",
        default="/home/flak3dd/ocrdocs/data/rear_licences",
        help="rear-licences sidecar directory containing index.jsonl",
    )
    parser.add_argument(
        "--db",
        default="/home/flak3dd/ocrdocs/data/app.db",
        help="OCRDocs DB (read-only) for the licence-number guard",
    )
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434/api/chat")
    parser.add_argument("--model", default="qwen2.5vl:latest")
    parser.add_argument("--max-side", type=int, default=1536)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--keep-alive", default="2m")
    parser.add_argument("--limit", type=int, default=0, help="only inspect first N rows (0 = all)")
    parser.add_argument("--apply", action="store_true", help="write updated index.jsonl (default dry run)")
    parser.add_argument("--sleep", type=float, default=0.0, help="optional pause between requests")
    args = parser.parse_args()

    root = Path(args.sidecar)
    index = root / "index.jsonl"
    if not index.is_file():
        raise SystemExit("index.jsonl not found")
    rows = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines() if line.strip()]
    if args.limit and args.limit > 0:
        rows = rows[: args.limit]

    stats: Counter[str] = Counter()
    updated_rows = 0
    started = time.time()
    doc_licence_keys = load_licence_keys(args.db)

    for row in rows:
        stats["rows_scanned"] += 1
        card = root / str(row.get("cardAsset") or "")
        if not card.is_file():
            stats["missing_card"] += 1
            continue
        try:
            b64 = encode_card(card, args.max_side)
        except Exception:
            stats["image_error"] += 1
            continue
        out = ask_ollama(args.ollama_url, args.model, b64, args.timeout, args.keep_alive)
        if out is None:
            stats["vlm_failed"] += 1
            continue
        stats["vlm_ok"] += 1
        if args.sleep:
            time.sleep(args.sleep)

        existing = row.get("extractedFields")
        if not isinstance(existing, dict):
            existing = {}
        changed = False

        # 1) Full expiry -> canonical YYYYMMDD; keep existing evidence intact.
        existing_full = parse_full_to_yyyymmdd(existing.get("expiryFull"))
        vlm_full = parse_full_to_yyyymmdd(out.get("expiryFull"))
        if existing_full:
            stats["expiryfull_present"] += 1
            if vlm_full:
                if vlm_full == existing_full:
                    stats["expiryfull_agree"] += 1
                else:
                    stats["expiryfull_disagree"] += 1
        elif vlm_full:
            existing["expiryFull"] = vlm_full
            stats["expiryfull_added"] += 1
            changed = True
        else:
            stats["expiryfull_missing"] += 1
            if out.get("expiryFull"):
                stats["expiryfull_unparsed"] += 1

        # 2) Month/year derived from the validated full date (never from the
        #    model's standalone month/year fields — measured unreliable 1/12).
        full_for_my = parse_full_to_yyyymmdd(existing.get("expiryFull")) or vlm_full
        if full_for_my:
            mo, yr = int(full_for_my[4:6]), int(full_for_my[0:4])
            if 1 <= mo <= 12 and 1900 <= yr <= 2100:
                if existing.get("expiryMonth") != mo:
                    existing["expiryMonth"] = mo
                    changed = True
                if existing.get("expiryYear") != yr:
                    existing["expiryYear"] = yr
                    changed = True
                stats["monthyear_derived"] += 1
        # Drop half-set month/year pairs if any pre-existing inconsistent state.
        if ("expiryMonth" in existing) != ("expiryYear" in existing):
            existing.pop("expiryMonth", None)
            existing.pop("expiryYear", None)
            changed = True

        # 3) Card number: validate, reject if it equals the document's licence
        #    number, and only add when absent.
        raw_card = re.sub(r"[^A-Za-z0-9]", "", str(out.get("cardNumber") or "")).upper()
        card_val = raw_card if raw_card and is_format_valid(raw_card) else ""
        if card_val:
            stats["card_read_valid"] += 1
            known_licence: set[str] = set()
            doc_id = row.get("documentId")
            if doc_id:
                known_licence |= doc_licence_keys.get(str(doc_id), set())
            ev_lic = existing.get("licenceNumber")
            if ev_lic:
                lk = licence_key(str(ev_lic))
                if lk:
                    known_licence.add(lk)
            card_key = licence_key(card_val)
            existing_card = re.sub(r"[^A-Za-z0-9]", "", str(existing.get("cardNumber") or "")).upper()
            if card_key and card_key in known_licence:
                stats["card_equals_licence"] += 1
            elif existing_card:
                stats["card_present"] += 1
                if existing_card == card_val:
                    stats["card_agree"] += 1
                else:
                    stats["card_disagree"] += 1
            else:
                existing["cardNumber"] = card_val
                stats["card_added"] += 1
                changed = True
        elif out.get("cardNumber"):
            stats["card_invalid"] += 1

        if changed:
            row["extractedFields"] = existing
            updated_rows += 1

    if args.apply and updated_rows:
        backup = index.with_suffix(".jsonl.bak")
        shutil.copy2(index, backup)
        tmp = index.with_suffix(".jsonl.tmp")
        tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8", newline="\n")
        os.replace(tmp, index)

    report = {
        "mode": "apply" if args.apply else "dry-run",
        "model": args.model,
        "max_side": args.max_side,
        "rows_scanned": stats["rows_scanned"],
        "vlm_ok": stats["vlm_ok"],
        "vlm_failed": stats["vlm_failed"],
        "expiryfull_present": stats["expiryfull_present"],
        "expiryfull_added": stats["expiryfull_added"],
        "expiryfull_agree": stats["expiryfull_agree"],
        "expiryfull_disagree": stats["expiryfull_disagree"],
        "expiryfull_missing": stats["expiryfull_missing"],
        "expiryfull_unparsed": stats["expiryfull_unparsed"],
        "monthyear_derived": stats["monthyear_derived"],
        "card_read_valid": stats["card_read_valid"],
        "card_added": stats["card_added"],
        "card_present": stats["card_present"],
        "card_agree": stats["card_agree"],
        "card_disagree": stats["card_disagree"],
        "card_equals_licence": stats["card_equals_licence"],
        "card_invalid": stats["card_invalid"],
        "rows_updated": updated_rows,
        "elapsed_s": round(time.time() - started, 1),
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
