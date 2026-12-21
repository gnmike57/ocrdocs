"""Tests for the local Tesseract/CLI OCR fallback script."""
from __future__ import annotations

import shutil
import time
import zipfile
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

import local_ocr_fallback as lf


def _font(size: int = 30):
    for candidate in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "C:/Windows/Fonts/arial.ttf",
    ):
        if Path(candidate).is_file():
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()


def test_text_docx_and_rtf_extract_without_ocr(tmp_path: Path):
    txt = tmp_path / "note.txt"
    txt.write_text("Family Name: TESTERSON\nBSB: 062-000\n", encoding="utf-8")
    text, engine, err = lf._ocr_file(txt, tmp_path, time.monotonic() + 30)
    assert engine == "local-text-fallback" and "TESTERSON" in (text or "") and not err

    docx = tmp_path / "note.docx"
    with zipfile.ZipFile(docx, "w") as zf:
        zf.writestr("word/document.xml", "<w:document><w:body><w:p><w:r><w:t>Given Name</w:t></w:r></w:p></w:body></w:document>")
    text, engine, err = lf._ocr_file(docx, tmp_path, time.monotonic() + 30)
    assert engine == "local-docx-fallback" and "Given Name" in (text or "")

    rtf = tmp_path / "note.rtf"
    rtf.write_text(r"{\rtf1\ansi Family Name: TESTERSON\par BSB: 062-000}", encoding="ascii")
    text, engine, err = lf._ocr_file(rtf, tmp_path, time.monotonic() + 30)
    assert engine == "local-rtf-fallback" and "TESTERSON" in (text or "")


def test_image_ocr_uses_tesseract_cli(tmp_path: Path):
    if not lf._find_tesseract():
        pytest.skip("tesseract binary not found on this machine")
    img = Image.new("RGB", (900, 260), "white")
    draw = ImageDraw.Draw(img)
    draw.text((30, 60), "Family Name: TESTERSON", fill="black", font=_font(34))
    draw.text((30, 130), "BSB: 062-000", fill="black", font=_font(34))
    path = tmp_path / "sample.png"
    img.save(path)
    text, engine, err = lf._ocr_file(path, tmp_path, time.monotonic() + 60)
    assert engine == "local-tesseract-fallback" and not err
    assert "TESTERSON" in (text or "")
    assert "062" in (text or "")


def test_missing_original_returns_honest_none(tmp_path: Path):
    missing = tmp_path / "missing.png"
    text, _engine, err = lf._ocr_file(missing, tmp_path, time.monotonic() + 5)
    assert text is None and err


def test_main_claims_processes_and_posts_result(tmp_path: Path):
    """End-to-end against a stub queue server: claim -> download -> OCR -> result."""
    if not lf._find_tesseract():
        pytest.skip("tesseract binary not found on this machine")
    import http.server
    import json
    import subprocess
    import sys
    import threading

    img = Image.new("RGB", (900, 240), "white")
    draw = ImageDraw.Draw(img)
    draw.text((30, 70), "Family Name: TESTERSON", fill="black", font=_font(32))
    img_path = tmp_path / "input.png"
    img.save(img_path)
    img_bytes = img_path.read_bytes()

    state = {"claimed": False, "posted": None}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, code, body=b"", content_type="application/json"):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_GET(self):
            if self.headers.get("Authorization") != "Bearer test-token":
                self._send(401, b"{}")
                return
            if self.path == "/api/jobs/claim":
                if state["claimed"]:
                    self._send(204)
                    return
                state["claimed"] = True
                body = json.dumps({
                    "job": {"id": "job-12345678"},
                    "document": {"id": "doc-1", "filename": "scan.png"},
                }).encode()
                self._send(200, body)
                return
            if self.path == "/api/jobs/job-12345678/file":
                self._send(200, img_bytes, "image/png")
                return
            self._send(404, b"{}")

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(length)
            state["posted"] = json.loads(data.decode("utf-8"))
            self._send(201, b"{}")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        script = Path(__file__).resolve().parents[2] / "scripts" / "local_ocr_fallback.py"
        proc = subprocess.run(
            [
                sys.executable,
                str(script),
                "--server",
                f"http://127.0.0.1:{server.server_address[1]}",
                "--token",
                "test-token",
                "--max-jobs",
                "1",
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        posted = state["posted"]
        assert posted and posted["status"] == "SUCCESS"
        assert posted["engineUsed"] == "local-tesseract-fallback"
        assert "TESTERSON" in posted["rawText"]
        assert "TESTERSON" not in proc.stdout and "TESTERSON" not in proc.stderr
    finally:
        server.shutdown()
        server.server_close()
