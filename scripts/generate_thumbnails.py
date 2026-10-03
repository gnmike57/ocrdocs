#!/usr/bin/env python3
"""Backfill document thumbnails from the stored originals.

Thumbnails are normally produced by the OCR worker and posted with each
result. Documents extracted before that existed (and any document the worker
never thumbnailed) can be filled in directly on the host that owns the data:

  sudo python3 scripts/generate_thumbnails.py                 # all missing
  sudo python3 scripts/generate_thumbnails.py --limit 500     # canary batch

Writes <thumbs-dir>/<documentId>.webp (data/thumbs next to the database by
default, matching the server''s OCRDOCS_THUMBS_DIR default). Idempotent:
existing thumbnails are skipped, so re-running is cheap. Visual formats only:
images and PDFs; text/office formats have no page image to shrink.
"""
import argparse
import io
import os
import sqlite3
import sys

VISUAL_MIME_PREFIXES = ("image/", "application/pdf")
MAX_PX = 240


def first_page_image(path):
    """Open an image, or render page 1 of a PDF. Returns a PIL image or None."""
    try:
        from PIL import Image

        return Image.open(path)
    except Exception:
        pass
    try:
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(path)
        return pdf[0].render(scale=1.0).to_pil()
    except Exception:
        return None


def make_thumbnail(path, max_px=MAX_PX):
    im = first_page_image(path)
    if im is None:
        return None
    if getattr(im, "n_frames", 1) > 1:
        im.seek(0)
    im = im.convert("RGB")
    im.thumbnail((max_px, max_px))
    buf = io.BytesIO()
    try:
        im.save(buf, format="WEBP", quality=70)
    except Exception:
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=75)
    return buf.getvalue()


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Backfill document thumbnails from stored originals.")
    ap.add_argument("--db", default="/home/flak3dd/ocrdocs/data/app.db")
    ap.add_argument("--thumbs-dir", default=None, help="default: <db dir>/thumbs")
    ap.add_argument("--limit", type=int, default=0, help="max documents to generate (0 = all)")
    ap.add_argument("--max-px", type=int, default=MAX_PX)
    args = ap.parse_args()

    db_path = os.path.abspath(args.db)
    thumbs_dir = args.thumbs_dir or os.path.join(os.path.dirname(db_path), "thumbs")
    os.makedirs(thumbs_dir, exist_ok=True)

    # Keep ownership consistent with the data directory when run as root, so
    # the app user can keep reading (and a later worker write can replace) the
    # files this script creates.
    owner = None
    try:
        st = os.stat(db_path)
        owner = (st.st_uid, st.st_gid)
    except OSError:
        owner = None
    if owner and os.geteuid() == 0:
        try:
            os.chown(thumbs_dir, owner[0], owner[1])
        except OSError:
            pass

    db = sqlite3.connect("file:" + db_path + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    rows = db.execute(
        "SELECT id, filename, original_path, mime_type FROM documents ORDER BY uploaded_at"
    ).fetchall()
    targets = [r for r in rows if (r["mime_type"] or "").startswith(VISUAL_MIME_PREFIXES)]
    print(f"documents: {len(rows)} | visual (image/pdf): {len(targets)} | thumbs dir: {thumbs_dir}", flush=True)

    generated = skipped = missing = no_image = 0
    processed = 0
    for r in targets:
        if any(os.path.exists(os.path.join(thumbs_dir, r["id"] + ext)) for ext in (".webp", ".jpg", ".png")):
            skipped += 1
            continue
        if args.limit and processed >= args.limit:
            break
        processed += 1
        if not os.path.exists(r["original_path"]):
            missing += 1
            continue
        try:
            data = make_thumbnail(r["original_path"], args.max_px)
        except Exception:
            data = None
        if not data:
            no_image += 1
            continue
        ext = ".webp" if data[:4] == b"RIFF" else ".jpg"
        target = os.path.join(thumbs_dir, r["id"] + ext)
        tmp = target + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, target)
        if owner and os.geteuid() == 0:
            try:
                os.chown(target, owner[0], owner[1])
            except OSError:
                pass
        generated += 1
        if generated % 500 == 0:
            print(f"  generated {generated} ...", flush=True)

    print(
        f"done: generated={generated} skipped_existing={skipped} missing_file={missing} no_image={no_image}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
