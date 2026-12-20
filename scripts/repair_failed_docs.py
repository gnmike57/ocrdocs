#!/usr/bin/env python3
"""Safe PIL re-save repair pass for failed OCR originals in the decode error classes.

Selects failed documents whose latest errored failed job maps to one of
``decode_corrupt``, ``decode_truncated`` or ``decode_frame_error`` using the
same regex mapping and latest-job ordering as ``scripts/triage_failed_docs.py``.
For each selected original (opened read-only), attempts:

  1. ``ImageFile.LOAD_TRUNCATED_IMAGES = True`` -> first frame (WebP seek(0)) ->
     ``ImageOps.exif_transpose`` -> load -> JPEG quality 92 (alpha composited on
     white) written to a hashed filename in ``--out-dir``;
  2. if that fails, the same load path saved as PNG (preserving alpha);
  3. otherwise counted as failed with a fixed reason class only.

Every encoded output is reopened with PIL and checked for non-zero size and
dimensions (plus JPEG EOI / PNG IEND end markers) before being reported as
repaired. Originals are never modified or deleted. ``--verify-only`` performs
the full load + re-encode + verify cycle in memory and writes nothing.

Privacy contract: prints ONE aggregate JSON report only. Filenames, original
paths, document ids, hashes, per-document pixel dimensions and raw exception
strings are never printed.

Usage:
  python scripts/repair_failed_docs.py --verify-only
  python scripts/repair_failed_docs.py --out-dir /tmp/ocrdocs-repaired --json /tmp/repair.json
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import sqlite3
import sys
import tempfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageFile, ImageOps

DEFAULT_DB = "/home/flak3dd/ocrdocs/data/app.db"
DEFAULT_WORKERS = min(8, os.cpu_count() or 1)

# ---------------------------------------------------------------------------
# Fixed error vocabulary copied verbatim from scripts/triage_failed_docs.py so
# the selection mapping matches the triage report (258/20/11 = 289 docs).
# ---------------------------------------------------------------------------
ERROR_CLASS_PATTERNS = (
    ("no_text_or_image", re.compile(r"no extractable text or usable image content", re.I)),
    ("no_text_detected", re.compile(r"no readable text detected", re.I)),
    (
        "decode_corrupt",
        re.compile(
            r"broken data stream when reading image file"
            r"|unrecognized data stream contents"
            r"|broken png file"
            r"|could not create decoder object",
            re.I,
        ),
    ),
    ("decode_truncated", re.compile(r"image file is truncated|truncated file read", re.I)),
    ("decode_frame_error", re.compile(r"failed to read next frame", re.I)),
    ("pdf_corrupt", re.compile(r"pdfium: data format error", re.I)),
    ("pdf_password", re.compile(r"pdfium: incorrect password error", re.I)),
    ("docx_invalid", re.compile(r"is not a word file", re.I)),
    ("encoding_error", re.compile(r"codec can't decode", re.I)),
    ("timeout", re.compile(r"pipeline exceeded .*timeout", re.I)),
    ("parked_resilience", re.compile(r"parked for review by the resilience ladder", re.I)),
    ("lease_expired", re.compile(r"worker lease expired", re.I)),
)

TARGET_ERROR_CLASSES = ("decode_corrupt", "decode_truncated", "decode_frame_error")

# Fixed failure reason vocabulary (aggregated only; raw exceptions never leave a worker).
REASON_CLASSES = ("decode_failed", "encode_failed", "verify_failed")

# Attempt order: (PIL format, file extension, output MIME type).
ATTEMPTS = (
    ("JPEG", "jpg", "image/jpeg"),
    ("PNG", "png", "image/png"),
)


def classify_error(text: str) -> str:
    s = (text or "").strip()
    for label, pattern in ERROR_CLASS_PATTERNS:
        if pattern.search(s):
            return label
    return "other"


def norm_mime(value: str | None) -> str:
    m = (value or "").strip().lower()
    return m or "unknown"


def connect_readonly(path: str) -> sqlite3.Connection:
    db_path = Path(path).expanduser().resolve()
    if not db_path.is_file():
        raise SystemExit("database not found")
    try:
        con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=30)
        con.execute("PRAGMA query_only = ON")
    except sqlite3.Error as exc:
        raise SystemExit(f"cannot open database read-only: {exc}") from exc
    return con


def select_targets(con: sqlite3.Connection, limit: int) -> list[dict]:
    """Failed docs whose latest errored failed job is in TARGET_ERROR_CLASSES.

    Mirrors triage_failed_docs.build_report(): jobs limited to status='failed',
    ordered by (completed_at, started_at, id); docs ordered by id for
    deterministic processing/limit behaviour.
    """
    failed_docs: dict[str, tuple[str, str]] = {}
    for doc_id, mime_value, original_path in con.execute(
        "SELECT id, mime_type, original_path FROM documents WHERE status = 'failed'"
    ):
        failed_docs[doc_id] = (norm_mime(mime_value), original_path or "")

    errored_jobs_by_doc: dict[str, list[tuple[str, str, str, str]]] = defaultdict(list)
    for job_id, doc_id, error, completed_at, started_at in con.execute(
        "SELECT id, document_id, error, completed_at, started_at FROM jobs WHERE status = 'failed'"
    ):
        if doc_id not in failed_docs:
            continue
        error_text = (error or "").strip()
        if error_text:
            errored_jobs_by_doc[doc_id].append(
                (completed_at or "", started_at or "", job_id, error_text)
            )

    targets: list[dict] = []
    for doc_id in sorted(failed_docs):
        rows = errored_jobs_by_doc.get(doc_id, [])
        if not rows:
            continue
        latest = max(rows, key=lambda row: (row[0], row[1], row[2]))
        error_class = classify_error(latest[3])
        if error_class not in TARGET_ERROR_CLASSES:
            continue
        mime, original_path = failed_docs[doc_id]
        targets.append(
            {
                "doc_id": doc_id,
                "mime": mime,
                "error_class": error_class,
                "original_path": original_path,
            }
        )
        if limit and len(targets) >= limit:
            break
    return targets


class _StageError(Exception):
    """Carries only a fixed reason class; never exposes raw exception text."""

    def __init__(self, stage: str):
        super().__init__(stage)
        self.stage = stage


def _has_alpha(img: Image.Image) -> bool:
    if img.mode in ("RGBA", "LA", "PA"):
        return True
    return img.mode == "P" and "transparency" in img.info


def _prepare_for_format(img: Image.Image, fmt: str) -> Image.Image:
    if fmt == "JPEG":
        if _has_alpha(img):
            rgba = img.convert("RGBA")
            background = Image.new("RGB", rgba.size, (255, 255, 255))
            background.paste(rgba, mask=rgba.getchannel("A"))
            return background
        if img.mode != "RGB":
            return img.convert("RGB")
        return img
    # PNG: preserve alpha; normalise modes PNG cannot store.
    if _has_alpha(img):
        if img.mode == "RGBA":
            return img
        return img.convert("RGBA")
    if img.mode in ("1", "L", "P", "RGB", "I;16"):
        return img
    return img.convert("RGB")


def _has_valid_end_markers(data_head: bytes, data_tail: bytes, fmt: str) -> bool:
    if fmt == "JPEG":
        return data_head[:3] == b"\xff\xd8\xff" and data_tail[-2:] == b"\xff\xd9"
    if fmt == "PNG":
        return data_head[:8] == b"\x89PNG\r\n\x1a\n" and b"IEND" in data_tail[-16:]
    return False


def _verify_bytes(data: bytes, fmt: str) -> None:
    if not data:
        raise ValueError("empty output")
    if not _has_valid_end_markers(data[:16], data[-32:], fmt):
        raise ValueError("missing end marker")
    with Image.open(io.BytesIO(data)) as check:
        check.load()
        width, height = check.size
        if width <= 0 or height <= 0:
            raise ValueError("zero dimensions")


def _verify_file(path: str, fmt: str) -> None:
    size = os.path.getsize(path)
    if size <= 0:
        raise ValueError("empty output")
    with open(path, "rb") as handle:
        head = handle.read(16)
        handle.seek(max(0, size - 32))
        tail = handle.read(32)
    if not _has_valid_end_markers(head, tail, fmt):
        raise ValueError("missing end marker")
    with Image.open(path) as check:
        check.load()
        width, height = check.size
        if width <= 0 or height <= 0:
            raise ValueError("zero dimensions")


def _encode_attempt(src_path: str, fmt: str, target_path: str | None) -> int:
    """Load original (read-only) and encode to fmt; verify the encoded output.

    Returns the encoded byte count. Raises _StageError with a fixed stage label
    on failure. When target_path is None the output is encoded in memory and
    nothing is written.
    """
    stage = "decode_failed"
    part_path: str | None = None
    save_kwargs = {"quality": 92} if fmt == "JPEG" else {}
    try:
        ImageFile.LOAD_TRUNCATED_IMAGES = True
        with Image.open(src_path) as img:
            # First frame only (WebP multiframe / animated inputs).
            try:
                img.seek(0)
            except Exception:
                pass
            try:
                transposed = ImageOps.exif_transpose(img)
            except Exception:
                transposed = img
            transposed.load()
            prepared = _prepare_for_format(transposed, fmt)

            stage = "encode_failed"
            if target_path is None:
                buf = io.BytesIO()
                prepared.save(buf, format=fmt, **save_kwargs)
                encoded = buf.getvalue()
                bytes_out = len(encoded)
            else:
                part_path = target_path + ".part"
                prepared.save(part_path, format=fmt, **save_kwargs)
                bytes_out = os.path.getsize(part_path)
    except _StageError:
        raise
    except Exception as exc:
        if part_path is not None:
            try:
                os.remove(part_path)
            except OSError:
                pass
        raise _StageError(stage) from exc

    try:
        stage = "verify_failed"
        if target_path is None:
            _verify_bytes(encoded, fmt)
        else:
            _verify_file(part_path, fmt)
            os.replace(part_path, target_path)
            part_path = None
    except _StageError:
        raise
    except Exception as exc:
        if part_path is not None:
            try:
                os.remove(part_path)
            except OSError:
                pass
        raise _StageError(stage) from exc
    return bytes_out


def _repair_one(item: dict, out_dir: str | None) -> dict:
    """Repair one original; returns aggregate-safe result fields only."""
    src_path = item["original_path"]
    try:
        bytes_in = os.path.getsize(src_path)
    except OSError:
        bytes_in = 0
    digest = hashlib.sha256(str(item["doc_id"]).encode("utf-8")).hexdigest()[:24]
    last_reason = REASON_CLASSES[0]

    for fmt, ext, out_mime in ATTEMPTS:
        target = None if out_dir is None else os.path.join(out_dir, f"{digest}.{ext}")
        try:
            bytes_out = _encode_attempt(src_path, fmt, target)
            return {
                "outcome": "repaired",
                "error_class": item["error_class"],
                "mime": item["mime"],
                "output_mime": out_mime,
                "bytes_in": int(bytes_in),
                "bytes_out": int(bytes_out),
            }
        except _StageError as exc:
            last_reason = exc.stage
        except Exception:
            last_reason = "decode_failed"

    return {
        "outcome": "failed",
        "error_class": item["error_class"],
        "mime": item["mime"],
        "reason": last_reason,
        "bytes_in": int(bytes_in),
        "bytes_out": 0,
    }


def build_report(
    targets: list[dict],
    work: list[dict],
    results: list[dict],
    verify_only: bool,
    skipped_missing: int,
) -> dict:
    submitted_by_error: Counter = Counter(t["error_class"] for t in targets)
    submitted_mimes = sorted({t["mime"] for t in targets})
    repaired_by_error: Counter = Counter()
    failed_by_error: Counter = Counter()
    repaired_by_mime: Counter = Counter()
    repaired_by_output_mime: Counter = Counter()
    failed_by_reason: Counter = Counter()
    total_bytes_in = 0
    total_bytes_out = 0
    repaired = 0
    failed = 0

    for result in results:
        total_bytes_in += result["bytes_in"]
        if result["outcome"] == "repaired":
            repaired += 1
            total_bytes_out += result["bytes_out"]
            repaired_by_error[result["error_class"]] += 1
            repaired_by_mime[result["mime"]] += 1
            repaired_by_output_mime[result["output_mime"]] += 1
        else:
            failed += 1
            failed_by_error[result["error_class"]] += 1
            failed_by_reason[result["reason"]] += 1

    return {
        "verify_only": bool(verify_only),
        "submitted": len(targets),
        "attempted": len(work),
        "repaired": repaired,
        "failed": failed,
        "skipped_missing": skipped_missing,
        "submitted_by_error_class": {c: int(submitted_by_error.get(c, 0)) for c in TARGET_ERROR_CLASSES},
        "repaired_by_error_class": {c: int(repaired_by_error.get(c, 0)) for c in TARGET_ERROR_CLASSES},
        "failed_by_error_class": {c: int(failed_by_error.get(c, 0)) for c in TARGET_ERROR_CLASSES},
        "repaired_by_mime": {m: int(repaired_by_mime.get(m, 0)) for m in submitted_mimes},
        "repaired_by_output_mime": {
            "image/jpeg": int(repaired_by_output_mime.get("image/jpeg", 0)),
            "image/png": int(repaired_by_output_mime.get("image/png", 0)),
        },
        "failed_by_reason_class": {r: int(failed_by_reason.get(r, 0)) for r in REASON_CLASSES},
        "total_bytes_in": int(total_bytes_in),
        "total_bytes_out": int(total_bytes_out),
        "output_files_written": 0 if verify_only else int(repaired),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Safe PIL re-save repair pass for failed decode originals (read-only DB).")
    parser.add_argument("--db", default=DEFAULT_DB, help=f"SQLite database path (default: {DEFAULT_DB})")
    parser.add_argument(
        "--out-dir",
        default=None,
        help="directory for repaired copies (default: <tempdir>/ocrdocs-repaired); ignored with --verify-only",
    )
    parser.add_argument("--limit", type=int, default=0, metavar="N", help="max documents to process (0 = all)")
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="load + re-encode + verify in memory; write no repaired files and do not create out-dir",
    )
    parser.add_argument("--json", metavar="PATH", help="optional path to write the JSON report")
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help=f"worker threads (default: {DEFAULT_WORKERS})",
    )
    args = parser.parse_args(argv)
    if args.limit < 0:
        parser.error("--limit must be >= 0")
    if args.workers < 1:
        parser.error("--workers must be >= 1")

    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    out_dir: str | None = None
    if not args.verify_only:
        out_path = (
            Path(args.out_dir).expanduser()
            if args.out_dir
            else Path(tempfile.gettempdir()) / "ocrdocs-repaired"
        )
        out_path.mkdir(parents=True, exist_ok=True)
        out_dir = str(out_path)

    con = connect_readonly(args.db)
    try:
        targets = select_targets(con, args.limit)
    finally:
        con.close()

    work = [
        t for t in targets
        if t["original_path"] and os.path.isfile(t["original_path"])
    ]
    skipped_missing = len(targets) - len(work)

    if work:
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            results = list(pool.map(lambda item: _repair_one(item, out_dir), work))
    else:
        results = []

    report = build_report(targets, work, results, args.verify_only, skipped_missing)
    payload = json.dumps(report, indent=2, sort_keys=True)
    if args.json:
        report_path = Path(args.json).expanduser()
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
