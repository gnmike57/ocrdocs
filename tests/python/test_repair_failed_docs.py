"""Synthetic tests for scripts/repair_failed_docs.py.

Fast and offline: builds a tiny SQLite DB plus truncated JPEG / PNG and an
animated WebP fixture in tmp_path, then runs the CLI end to end. Verifies
read-only selection parity with the triage mapping, verify-only writing
nothing, real writes using hashed file names (original files untouched), PNG
fallback preserving alpha, and aggregate-only output with no PII leakage.
"""
import io
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
SCRIPTS_DIR = REPO_ROOT / "scripts"
SCRIPT = SCRIPTS_DIR / "repair_failed_docs.py"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import repair_failed_docs as repair  # noqa: E402


def _make_image(mode: str = "RGB", size: tuple[int, int] = (240, 180)) -> Image.Image:
    im = Image.new("RGB", size, "white")
    draw = ImageDraw.Draw(im)
    for y in range(10, size[1] - 10, 14):
        draw.rectangle([10, y, size[0] - 10, y + 4], fill=(20, 40, 180))
    draw.ellipse([40, 30, 120, 110], fill=(220, 30, 30))
    if mode == "RGBA":
        im = im.convert("RGBA")
        alpha = Image.new("L", size, 255)
        ImageDraw.Draw(alpha).rectangle([0, 0, 60, 60], fill=80)
        im.putalpha(alpha)
    return im


def _save_bytes(im: Image.Image, fmt: str, **kwargs) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format=fmt, **kwargs)
    return buf.getvalue()


def _write_truncated_jpeg(path: Path) -> None:
    data = _save_bytes(_make_image("RGB"), "JPEG", quality=90)
    path.write_bytes(data[:-200])


def _write_truncated_png(path: Path) -> None:
    data = _save_bytes(_make_image("RGBA"), "PNG")
    path.write_bytes(data[:-40])


def _write_animated_webp(path: Path) -> None:
    frames = [_make_image("RGB"), _make_image("RGB").rotate(5)]
    path.write_bytes(
        _save_bytes(frames[0], "WEBP", save_all=True, append_images=frames[1:], duration=100, loop=0)
    )


def _build_db(tmp_path: Path) -> tuple[Path, dict]:
    files_dir = tmp_path / "originals"
    files_dir.mkdir()
    jpeg_path = files_dir / "secret-original-name.jpg"
    png_path = files_dir / "secret-png-name.png"
    webp_path = files_dir / "secret-webp-name.webp"
    other_path = files_dir / "other.jpg"
    latest_other_path = files_dir / "latest-other.jpg"
    extracted_path = files_dir / "extracted.jpg"
    corrupted_path = files_dir / "corrupted.jpg"
    missing_path = files_dir / "missing.jpg"

    _write_truncated_jpeg(jpeg_path)
    _write_truncated_png(png_path)
    _write_animated_webp(webp_path)
    other_path.write_bytes(_save_bytes(_make_image("RGB"), "JPEG", quality=90))
    _write_truncated_jpeg(latest_other_path)
    _write_truncated_jpeg(extracted_path)
    corrupted_path.write_bytes(b"\xff\xd8\xff" + b"\x00" * 64)

    paths = {
        "jpeg": jpeg_path,
        "png": png_path,
        "webp": webp_path,
        "corrupted": corrupted_path,
    }
    docs = [
        ("doc-a-secret-jpeg", "image/jpeg", str(jpeg_path), "failed"),
        ("doc-b-secret-png", "image/png", str(png_path), "failed"),
        ("doc-c-secret-webp", "image/webp", str(webp_path), "failed"),
        ("doc-d-corrupt", "image/jpeg", str(corrupted_path), "failed"),
        ("doc-e-missing", "image/jpeg", str(missing_path), "failed"),
        ("doc-f-other", "image/jpeg", str(other_path), "failed"),
        ("doc-g-latest-other", "image/jpeg", str(latest_other_path), "failed"),
        ("doc-h-extracted", "image/jpeg", str(extracted_path), "extracted"),
        ("doc-i-no-error", "image/jpeg", str(other_path), "failed"),
    ]
    jobs = [
        # Older decode_corrupt, newer decode_truncated -> doc-a counted as decode_truncated.
        ("job-a1", "doc-a-secret-jpeg", "failed", "broken data stream when reading image file",
         "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        ("job-a2", "doc-a-secret-jpeg", "failed", "image file is truncated (12 bytes not processed)",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        ("job-b1", "doc-b-secret-png", "failed", "broken data stream when reading image file",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        ("job-c1", "doc-c-secret-webp", "failed", "failed to read next frame",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        ("job-d1", "doc-d-corrupt", "failed", "unrecognized data stream contents",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        ("job-e1", "doc-e-missing", "failed", "could not create decoder object",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        ("job-f1", "doc-f-other", "failed", "no extractable text or usable image content",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        # Older decode_corrupt, newer no_text_or_image -> excluded.
        ("job-g1", "doc-g-latest-other", "failed", "broken png file",
         "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        ("job-g2", "doc-g-latest-other", "failed", "no readable text detected",
         "2026-01-03T00:00:00Z", "2026-01-03T00:00:00Z"),
        # Extracted doc with historical failed decode job -> excluded.
        ("job-h1", "doc-h-extracted", "failed", "broken data stream when reading image file",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
        # Failed doc whose only failed job has empty error -> excluded.
        ("job-i1", "doc-i-no-error", "failed", "   ",
         "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
    ]

    db_path = tmp_path / "app.db"
    con = sqlite3.connect(db_path)
    try:
        con.execute(
            "CREATE TABLE documents (id TEXT PRIMARY KEY, mime_type TEXT, original_path TEXT, status TEXT)"
        )
        con.execute(
            "CREATE TABLE jobs (id TEXT, document_id TEXT, status TEXT, error TEXT, completed_at TEXT, started_at TEXT)"
        )
        con.executemany("INSERT INTO documents VALUES (?, ?, ?, ?)", docs)
        con.executemany("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?)", jobs)
        con.commit()
    finally:
        con.close()
    return db_path, paths


def _run_cli(*args: str) -> tuple[dict, str]:
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=90,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout), proc.stdout


def test_error_mapping_matches_triage_script():
    import triage_failed_docs as triage

    assert repair.ERROR_CLASS_PATTERNS == triage.ERROR_CLASS_PATTERNS
    samples = [
        "broken data stream when reading image file",
        "unrecognized data stream contents",
        "broken png file",
        "could not create decoder object",
        "image file is truncated (12 bytes not processed)",
        "truncated file read",
        "failed to read next frame",
        "no extractable text or usable image content",
        "no readable text detected",
        "pdfium: data format error",
        "pdfium: incorrect password error",
        "something else entirely",
    ]
    for sample in samples:
        assert repair.classify_error(sample) == triage.classify_error(sample)


def test_select_targets_latest_errored_job_matches_expected_classes(tmp_path):
    db_path, _ = _build_db(tmp_path)
    con = repair.connect_readonly(str(db_path))
    try:
        assert con.execute("PRAGMA query_only").fetchone()[0] == 1
        targets = repair.select_targets(con, 0)
    finally:
        con.close()
    by_id = {t["doc_id"]: t["error_class"] for t in targets}
    assert by_id == {
        "doc-a-secret-jpeg": "decode_truncated",
        "doc-b-secret-png": "decode_corrupt",
        "doc-c-secret-webp": "decode_frame_error",
        "doc-d-corrupt": "decode_corrupt",
        "doc-e-missing": "decode_corrupt",
    }


def test_verify_only_writes_nothing_and_emits_aggregate_only(tmp_path):
    db_path, paths = _build_db(tmp_path)
    before = {k: p.read_bytes() for k, p in paths.items()}
    out_dir = tmp_path / "repaired-out"

    report, stdout = _run_cli(
        "--db", str(db_path), "--out-dir", str(out_dir), "--verify-only", "--workers", "2"
    )

    assert report["verify_only"] is True
    assert report["submitted"] == 5
    assert report["attempted"] == 4
    assert report["skipped_missing"] == 1
    assert report["repaired"] == 3
    assert report["failed"] == 1
    assert report["skipped_missing"] + report["repaired"] + report["failed"] == report["submitted"]
    assert report["submitted_by_error_class"] == {
        "decode_corrupt": 3,
        "decode_truncated": 1,
        "decode_frame_error": 1,
    }
    assert report["repaired_by_error_class"] == {
        "decode_corrupt": 1,
        "decode_truncated": 1,
        "decode_frame_error": 1,
    }
    assert report["failed_by_error_class"] == {
        "decode_corrupt": 1,
        "decode_truncated": 0,
        "decode_frame_error": 0,
    }
    assert report["repaired_by_mime"] == {"image/jpeg": 1, "image/png": 1, "image/webp": 1}
    assert report["failed_by_reason_class"]["decode_failed"] == 1
    assert report["total_bytes_out"] > 0
    assert report["total_bytes_in"] > 0
    assert report["output_files_written"] == 0
    assert not out_dir.exists()

    # No identifiers, paths, filenames or raw errors in the aggregate output.
    for forbidden in (
        "secret-original-name",
        "secret-png-name",
        "secret-webp-name",
        "doc-a-secret-jpeg",
        "doc-b-secret-png",
        "doc-c-secret-webp",
        "doc-d-corrupt",
        "doc-e-missing",
        str(tmp_path),
        "broken data stream",
        "image file is truncated",
    ):
        assert forbidden not in stdout

    assert {k: p.read_bytes() for k, p in paths.items()} == before


def test_real_repair_writes_hashed_copies_and_is_deterministic(tmp_path):
    db_path, paths = _build_db(tmp_path)
    before = {k: p.read_bytes() for k, p in paths.items()}
    out_dir = tmp_path / "repaired-out"

    report, _ = _run_cli("--db", str(db_path), "--out-dir", str(out_dir), "--verify-only")
    verify_report = report

    report, _ = _run_cli("--db", str(db_path), "--out-dir", str(out_dir), "--workers", "2")
    assert report["verify_only"] is False
    assert report["repaired"] == 3
    assert report["failed"] == 1
    assert report["output_files_written"] == 3
    assert report["total_bytes_out"] == verify_report["total_bytes_out"]
    assert report["total_bytes_in"] == verify_report["total_bytes_in"]

    outputs = sorted(out_dir.iterdir())
    assert len(outputs) == 3
    for output in outputs:
        assert len(output.stem) == 24 and all(c in "0123456789abcdef" for c in output.stem)
        assert output.suffix in (".jpg", ".png")
        assert "secret" not in output.name
        with Image.open(output) as im:
            im.load()
            assert im.width > 0 and im.height > 0
    assert list(out_dir.glob("*.part")) == []
    assert {k: p.read_bytes() for k, p in paths.items()} == before

    first = {p.name: p.read_bytes() for p in outputs}
    report2, _ = _run_cli("--db", str(db_path), "--out-dir", str(tmp_path / "repaired-out-2"))
    assert report2 == report
    second = {p.name: p.read_bytes() for p in (tmp_path / "repaired-out-2").iterdir()}
    assert second == first


def test_limit_is_deterministic_by_doc_id(tmp_path):
    db_path, _ = _build_db(tmp_path)
    report, _ = _run_cli("--db", str(db_path), "--limit", "2", "--verify-only")
    assert report["submitted"] == 2
    assert report["attempted"] == 2
    assert report["repaired"] == 2
    assert report["submitted_by_error_class"] == {
        "decode_corrupt": 1,
        "decode_truncated": 1,
        "decode_frame_error": 0,
    }


def test_prepare_for_format_composites_alpha_on_white_for_jpeg():
    im = Image.new("RGBA", (2, 1))
    im.putpixel((0, 0), (255, 0, 0, 0))    # fully transparent red
    im.putpixel((1, 0), (0, 0, 255, 255))  # opaque blue

    jpeg_img = repair._prepare_for_format(im, "JPEG")
    assert jpeg_img.mode == "RGB"
    assert jpeg_img.getpixel((0, 0)) == (255, 255, 255)
    assert jpeg_img.getpixel((1, 0)) == (0, 0, 255)

    png_img = repair._prepare_for_format(im, "PNG")
    assert png_img.mode == "RGBA"
    assert png_img.getpixel((0, 0))[3] == 0


def test_png_fallback_preserves_alpha_when_jpeg_attempt_fails(monkeypatch, tmp_path):
    src = tmp_path / "orig.png"
    src.write_bytes(_save_bytes(_make_image("RGBA"), "PNG"))
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    calls = []

    def fake_encode(src_path, fmt, target_path):
        calls.append(fmt)
        if fmt == "JPEG":
            raise repair._StageError("encode_failed")
        with Image.open(src_path) as img:
            img.load()
            prepared = repair._prepare_for_format(img, "PNG")
            prepared.save(target_path, format="PNG")
        return target_path and Path(target_path).stat().st_size

    monkeypatch.setattr(repair, "_encode_attempt", fake_encode)
    item = {
        "doc_id": "doc-png-fallback",
        "mime": "image/png",
        "error_class": "decode_corrupt",
        "original_path": str(src),
    }
    result = repair._repair_one(item, str(out_dir))
    assert calls == ["JPEG", "PNG"]
    assert result["outcome"] == "repaired"
    assert result["output_mime"] == "image/png"
    outputs = list(out_dir.glob("*.png"))
    assert len(outputs) == 1
    with Image.open(outputs[0]) as im:
        assert im.mode == "RGBA"
