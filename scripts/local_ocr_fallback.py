#!/usr/bin/env python3
"""Local Tesseract/pdfium OCR fallback worker.

This is the server-side last-resort OCR path: it claims jobs from the same
queue endpoint as the GPU worker and resolves a document with only local
libraries/CLI (Tesseract, optionally pypdfium2 / pdftoppm, PIL, stdlib zipfile).
It needs no GPU, no transformer models, no cloud credentials and no network
beyond the local app server. The server validates the returned rawText with the
same TypeScript field matchers as any other worker result.

It is intentionally quiet: it logs only job ids, status, engine and character
counts -- never OCR text, filenames or document values (all PHI).

Exit codes:
  0  processed at least one job successfully (or no job was queued? no: 2)
  2  queue was empty / nothing claimed
  1  error or the claimed job failed to resolve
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
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".bmp", ".tiff", ".tif", ".webp"}
TEXT_EXTS = {".txt", ".xml", ".json", ".final"}
MAX_TEXT_CHARS = 2_000_000
MAX_OCR_PAGES = int(os.environ.get("OCRDOCS_LOCAL_FALLBACK_MAX_PAGES", "20"))
OCR_MAX_SIDE = int(os.environ.get("OCRDOCS_LOCAL_FALLBACK_MAX_SIDE", "3000"))
TESS_TIMEOUT = float(os.environ.get("OCRDOCS_LOCAL_FALLBACK_TESS_TIMEOUT", "45"))


def _log(message: str) -> None:
    print(f"[local-fallback] {message}", flush=True)


def _find_tesseract() -> Optional[str]:
    candidates = [
        os.environ.get("OCRDOCS_TESSERACT", ""),
        shutil.which("tesseract") or "",
        r"C:\Program Files\Tesseract-OCR\tesseract.exe",
        str(Path.home() / "AppData/Local/Programs/Tesseract-OCR/tesseract.exe"),
        "/usr/bin/tesseract",
        "/usr/local/bin/tesseract",
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def _find_pdftoppm() -> Optional[str]:
    candidates = [
        os.environ.get("OCRDOCS_PDFTOPPM", ""),
        shutil.which("pdftoppm") or "",
        "/usr/bin/pdftoppm",
        r"C:\Program Files\Git\mingw64\bin\pdftoppm.exe",
    ]
    # Winget poppler install (Windows dev boxes).
    winget = Path.home() / "AppData/Local/Microsoft/WinGet/Packages"
    if winget.is_dir():
        for match in winget.glob("oschwartz10612.Poppler*/**/Library/bin/pdftoppm.exe"):
            candidates.append(str(match))
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def _find_pdftotext() -> Optional[str]:
    candidates = [
        shutil.which("pdftotext") or "",
        "/usr/bin/pdftotext",
        r"C:\Program Files\Git\mingw64\bin\pdftotext.exe",
    ]
    winget = Path.home() / "AppData/Local/Microsoft/WinGet/Packages"
    if winget.is_dir():
        for match in winget.glob("oschwartz10612.Poppler*/**/Library/bin/pdftotext.exe"):
            candidates.append(str(match))
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def _alnum_len(text: str) -> int:
    return sum(1 for ch in text if ch.isalnum())


def _run_tesseract(image_path: str, tesseract: Optional[str]) -> str:
    if not tesseract:
        return ""
    best = ""
    for psm in ("3", "6", "11"):
        try:
            proc = subprocess.run(
                [tesseract, image_path, "stdout", "-l", "eng", "--psm", psm],
                capture_output=True,
                timeout=TESS_TIMEOUT,
                check=False,
            )
        except Exception:
            continue
        text = proc.stdout.decode("utf-8", errors="replace") if proc.stdout else ""
        if _alnum_len(text) > _alnum_len(best):
            best = text
        if _alnum_len(best) >= 25:
            break
    return best.strip()


def _prepare_image_for_ocr(source: Path) -> Optional[Path]:
    """Downscale/cap a large image to a temporary PNG if PIL is available."""
    try:
        from PIL import Image  # type: ignore

        with Image.open(source) as img:
            try:
                img.draft("RGB", (OCR_MAX_SIDE * 2, OCR_MAX_SIDE * 2))
            except Exception:
                pass
            image = img.convert("RGB")
            if max(image.size) > OCR_MAX_SIDE:
                image.thumbnail((OCR_MAX_SIDE, OCR_MAX_SIDE))
            out = source.with_name(source.stem + ".local-fallback.png")
            image.save(out, "PNG")
            return out
    except Exception:
        return None


def _ocr_image_file(path: Path, tesseract: Optional[str], tmp: Path) -> str:
    prepared = _prepare_image_for_ocr(path)
    target = prepared or path
    try:
        return _run_tesseract(str(target), tesseract)
    finally:
        if prepared and prepared != path:
            try:
                prepared.unlink(missing_ok=True)
            except Exception:
                pass


def _extract_text_file(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="ignore")[:MAX_TEXT_CHARS]
    except Exception:
        try:
            return path.read_text(encoding="latin-1", errors="ignore")[:MAX_TEXT_CHARS]
        except Exception:
            return ""


def _extract_docx(path: Path) -> str:
    try:
        with zipfile.ZipFile(path) as zf:
            xml = zf.read("word/document.xml").decode("utf-8", errors="ignore")
    except Exception:
        return ""
    xml = xml.replace("</w:p>", "\n")
    parts = re.findall(r"<w:t[^>]*>(.*?)</w:t>", xml, flags=re.S)
    text = " ".join(parts)
    text = re.sub(r"&amp;", "&", text)
    text = re.sub(r"&lt;", "<", text)
    text = re.sub(r"&gt;", ">", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()[:MAX_TEXT_CHARS]


def _extract_rtf(path: Path) -> str:
    try:
        from striprtf.striprtf import rtf_to_text  # type: ignore

        return rtf_to_text(path.read_text(encoding="utf-8", errors="ignore"))[:MAX_TEXT_CHARS]
    except Exception:
        raw = _extract_text_file(path)
        raw = re.sub(r"\\par[d]?", "\n", raw)
        raw = re.sub(r"\\[a-zA-Z]+-?\d* ?", "", raw)
        raw = raw.replace("{", "").replace("}", "")
        return raw.strip()[:MAX_TEXT_CHARS]


def _extract_pdf(path: Path, tesseract: Optional[str], tmp: Path, deadline: float) -> str:
    # Native text layer first when present: cheap and exact.
    pdftotext = _find_pdftotext()
    if pdftotext:
        try:
            proc = subprocess.run(
                [pdftotext, str(path), "-"],
                capture_output=True,
                timeout=30,
                check=False,
            )
            native = proc.stdout.decode("utf-8", errors="replace") if proc.stdout else ""
            native = re.sub(r"^\s*--\s*\d+\s+of\s+\d+\s*--\s*$", "", native, flags=re.M)
            if _alnum_len(native) >= 8:
                return native[:MAX_TEXT_CHARS]
        except Exception:
            pass

    # Fall back to rasterising pages locally and running Tesseract.
    if not tesseract:
        return ""
    page_images: List[Path] = []
    try:
        import pypdfium2 as pdfium  # type: ignore

        doc = pdfium.PdfDocument(str(path))
        try:
            count = min(len(doc), MAX_OCR_PAGES)
            for index in range(count):
                if time.monotonic() > deadline:
                    break
                page = doc[index]
                bitmap = page.render(scale=200 / 72)
                pil = bitmap.to_pil().convert("RGB")
                out = tmp / f"page-{index + 1}.png"
                pil.save(out, "PNG")
                page_images.append(out)
                page.close()
        finally:
            doc.close()
    except Exception:
        page_images = []

    if not page_images:
        pdftoppm = _find_pdftoppm()
        if pdftoppm:
            prefix = tmp / "page"
            try:
                subprocess.run(
                    [pdftoppm, "-r", "200", "-png", "-f", "1", "-l", str(MAX_OCR_PAGES), str(path), str(prefix)],
                    capture_output=True,
                    timeout=max(30.0, deadline - time.monotonic()),
                    check=False,
                )
            except Exception:
                pass
            page_images = sorted(tmp.glob("page-*.png"))

    texts: List[str] = []
    for image in page_images:
        if time.monotonic() > deadline:
            break
        text = _ocr_image_file(image, tesseract, tmp)
        if text.strip():
            texts.append(text)
    return "\n".join(texts)[:MAX_TEXT_CHARS]


def _make_thumbnail(path: Path) -> Optional[str]:
    try:
        from PIL import Image  # type: ignore

        if path.suffix.lower() == ".pdf":
            return None
        with Image.open(path) as img:
            image = img.convert("RGB")
            image.thumbnail((240, 240))
            buf = io.BytesIO()
            image.save(buf, "WEBP", quality=70)
            data = buf.getvalue()
            if len(data) > 400 * 1024:
                return None
            return "data:image/webp;base64," + base64.b64encode(data).decode("ascii")
    except Exception:
        return None


def _ocr_file(path: Path, tmp: Path, deadline: float) -> Tuple[Optional[str], str, str]:
    """Return (raw_text_or_None, engine_label, error)."""
    ext = path.suffix.lower()
    if ext in TEXT_EXTS:
        text = _extract_text_file(path)
        return (text if text.strip() else None), "local-text-fallback", "" if text.strip() else "empty text"
    if ext == ".docx":
        text = _extract_docx(path)
        return (text if text.strip() else None), "local-docx-fallback", "" if text.strip() else "no docx text"
    if ext == ".rtf":
        text = _extract_rtf(path)
        return (text if text.strip() else None), "local-rtf-fallback", "" if text.strip() else "no rtf text"

    tesseract = _find_tesseract()
    if ext == ".pdf":
        text = _extract_pdf(path, tesseract, tmp, deadline)
        return (text if text.strip() else None), "local-tesseract-fallback", "" if text.strip() else "no text in PDF"
    if ext in IMAGE_EXTS:
        if not tesseract:
            return None, "local-tesseract-fallback", "tesseract binary not found"
        if time.monotonic() > deadline:
            return None, "local-tesseract-fallback", "timeout"
        text = _ocr_image_file(path, tesseract, tmp)
        return (text if text.strip() else None), "local-tesseract-fallback", "" if text.strip() else "no readable text"
    # Unknown extension: try tesseract only if it looks like an image.
    if tesseract:
        text = _run_tesseract(str(path), tesseract)
        if text.strip():
            return text, "local-tesseract-fallback", ""
    return None, "local-fallback", f"unsupported extension {ext or '?'}"


class Api:
    def __init__(self, server: str, token: str):
        self.server = server.rstrip("/")
        self.token = token

    def _request(self, method: str, path: str, body: Optional[bytes] = None, content_type: str | None = None, timeout: float = 60):
        headers = {"Authorization": f"Bearer {self.token}"}
        if content_type:
            headers["Content-Type"] = content_type
        req = urllib.request.Request(self.server + path, data=body, headers=headers, method=method)
        return urllib.request.urlopen(req, timeout=timeout)

    def claim(self):
        try:
            with self._request("GET", "/api/jobs/claim", timeout=30) as resp:
                if resp.status == 204:
                    return None
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code == 204:
                return None
            raise

    def download(self, job_id: str, filename: str, dest_dir: Path) -> Path:
        suffix = Path(filename or "document").suffix.lower()
        if not re.match(r"^\.[a-z0-9]{1,8}$", suffix or ""):
            suffix = ""
        dest = dest_dir / f"doc-{job_id[:8]}{suffix}"
        with self._request("GET", f"/api/jobs/{job_id}/file", timeout=120) as resp:
            dest.write_bytes(resp.read())
        return dest

    def post_result(self, job_id: str, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        with self._request("POST", f"/api/jobs/{job_id}/result", body=body, content_type="application/json", timeout=60) as resp:
            resp.read()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--server", default=os.environ.get("OCRDOCS_SERVER_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--token", default=os.environ.get("DGX_WORKER_TOKEN", ""))
    parser.add_argument("--max-jobs", type=int, default=1)
    parser.add_argument("--job-timeout", type=float, default=float(os.environ.get("OCRDOCS_LOCAL_FALLBACK_JOB_TIMEOUT", "150")))
    args = parser.parse_args()
    if not args.token:
        _log("error: DGX_WORKER_TOKEN / --token is required")
        return 1

    api = Api(args.server, args.token)
    processed = 0
    claimed_any = False
    for _ in range(max(1, args.max_jobs)):
        try:
            claim = api.claim()
        except Exception as exc:
            _log(f"claim error: {type(exc).__name__}: {str(exc)[:120]}")
            return 1
        if not claim:
            break
        claimed_any = True
        job = claim.get("job") or {}
        document = claim.get("document") or {}
        job_id = str(job.get("id") or "")
        if not job_id:
            continue
        started = time.monotonic()
        deadline = started + float(args.job_timeout)
        tmp_dir = Path(tempfile.mkdtemp(prefix="ocrdocs-local-fallback-"))
        try:
            local_path = api.download(job_id, str(document.get("filename") or "document"), tmp_dir)
            raw_text, engine, error = _ocr_file(local_path, tmp_dir, deadline)
            if not raw_text:
                api.post_result(job_id, {"status": "FAILED", "error": f"Local fallback OCR: {error or 'no text'}"})
                _log(f"job {job_id[:8]} FAILED ({error or 'no text'})")
                continue
            payload: Dict[str, Any] = {
                "status": "SUCCESS",
                "rawText": raw_text[:MAX_TEXT_CHARS],
                "engineUsed": engine,
                "passes": [
                    {
                        "passNumber": 1,
                        "enginesUsed": ["Tesseract" if "tesseract" in engine else engine],
                        "status": "COMPLETED",
                        "durationMs": round((time.monotonic() - started) * 1000, 1),
                        "fieldsExtracted": 0,
                    }
                ],
            }
            thumb = _make_thumbnail(local_path)
            if thumb:
                payload["thumbnail"] = thumb
            api.post_result(job_id, payload)
            processed += 1
            _log(f"job {job_id[:8]} SUCCESS ({engine}, {_alnum_len(raw_text)} alnum chars)")
        except Exception as exc:
            _log(f"job {job_id[:8]} error: {type(exc).__name__}: {str(exc)[:120]}")
            try:
                api.post_result(job_id, {"status": "FAILED", "error": f"Local fallback error: {type(exc).__name__}"})
            except Exception:
                pass
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    if processed > 0:
        return 0
    if not claimed_any:
        return 2
    return 1


if __name__ == "__main__":
    sys.exit(main())
