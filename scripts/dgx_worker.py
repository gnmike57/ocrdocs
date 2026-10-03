#!/usr/bin/env python3
"""
DGX pull-based job worker (Phase 2).

Polls the app server for queued documents, downloads the original, runs the
real multi-pass pipeline in ocr_spark_engine.py (process_document_multipass),
and posts the result back. The DGX always initiates the HTTP connection
outward — no inbound network access to the DGX box is required.

Every field this worker sends back comes from an actual pass that actually
ran (see ocr_spark_engine.process_document_multipass). This worker does not
invent pass timings, engine names, or field values.

Configuration (environment variables):
  OCRDOCS_SERVER_URL              Base URL of the app server, e.g.
                                   https://ais-dev-....run.app
  DGX_WORKER_TOKEN                 Shared-secret bearer token; must match the
                                   server's DGX_WORKER_TOKEN exactly.
  OCRDOCS_POLL_INTERVAL_SECONDS    Seconds to wait between polls when idle
                                   (default 5).
  OCRDOCS_MAX_PASSES               Max OCR passes per document (default 10).
  OCRDOCS_WORKER_DOWNLOAD_DIR      Scratch dir for downloaded originals
                                   (default: <tempdir>/ocrdocs_worker).
"""

import base64
import io
import os
import sys
import time
import json
import logging
import socket
import tempfile
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ocr_spark_engine import process_document_multipass  # noqa: E402

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)


def parse_server_urls(raw: str) -> List[str]:
    """Parse one or more candidate server URLs, in priority order.

    The GX10 (or any host) can be renamed, re-addressed, or have its mDNS alias
    change without warning. Accepting a list — `OCRDOCS_SERVER_URLS` — means the
    worker keeps working as long as ANY candidate answers, instead of dying
    because one hard-coded hostname stopped resolving.
    """
    seen: List[str] = []
    for chunk in (raw or "").replace(";", ",").replace("\n", ",").split(","):
        url = chunk.strip().rstrip("/")
        if url and url not in seen:
            seen.append(url)
    return seen


WORKER_TOKEN = os.environ.get("DGX_WORKER_TOKEN", "")
SERVER_URLS = parse_server_urls(
    os.environ.get("OCRDOCS_SERVER_URLS") or os.environ.get("OCRDOCS_SERVER_URL", "")
)
POLL_INTERVAL_SECONDS = float(os.environ.get("OCRDOCS_POLL_INTERVAL_SECONDS", "5"))
MAX_PASSES = int(os.environ.get("OCRDOCS_MAX_PASSES", "10"))
THUMB_MAX_PX = int(os.environ.get("OCRDOCS_THUMB_MAX_PX", "240"))
DOWNLOAD_DIR = Path(
    os.environ.get("OCRDOCS_WORKER_DOWNLOAD_DIR", str(Path(tempfile.gettempdir()) / "ocrdocs_worker"))
)
# Completed results are written here BEFORE the upload is attempted, so a server
# restart, a network drop, or a host rename mid-post cannot lose finished OCR
# work. The spool is flushed before every claim; the result endpoint is
# idempotent, so replaying a payload that actually landed is a safe no-op.
SPOOL_DIR = Path(os.environ.get("OCRDOCS_WORKER_SPOOL_DIR", str(DOWNLOAD_DIR / "spool")))
HEARTBEAT_PATH = Path(
    os.environ.get("OCRDOCS_WORKER_HEARTBEAT", str(DOWNLOAD_DIR / "worker-heartbeat.json"))
)
# Coarse outer deadline for one document's whole multipass run. Individual
# engine calls inside ocr_spark_engine already carry their own per-call
# timeout (OCRDOCS_ENGINE_TIMEOUT_SECONDS), but this is defense in depth: the
# worker has a single poll loop, so any one job hanging blocks every other
# queued document indefinitely without a job-level ceiling too.
#
# Deliberately NOT a persistent shared executor -- caught by review, not
# just theory: future.result(timeout=...) only stops the CALLER waiting, it
# cannot stop a genuinely hung thread. A shared max_workers=1 pool means the
# FIRST job that legitimately times out leaves that one worker slot
# permanently occupied by the orphaned call forever, so the second job's
# .submit() queues indefinitely behind it -- a single real timeout would
# have permanently stalled the entire worker for every job after it. Each
# job now gets a fresh single-use executor instead.
JOB_TIMEOUT_SECONDS = float(os.environ.get("OCRDOCS_JOB_TIMEOUT_SECONDS", "600"))

# Which candidate server answered last (sticky, so a healthy server keeps being
# used and a failover only happens when it actually fails).
_active_server_index = 0


def _server_order() -> List[str]:
    if not SERVER_URLS:
        return []
    return SERVER_URLS[_active_server_index:] + SERVER_URLS[:_active_server_index]


def _headers() -> Dict[str, str]:
    return {"Authorization": f"Bearer {WORKER_TOKEN}"}


def _rotate_server(failed_url: str, exc: Optional[BaseException] = None) -> None:
    """Move the failed URL to the back of the queue so the next call tries another."""
    global _active_server_index
    if failed_url in SERVER_URLS:
        _active_server_index = (SERVER_URLS.index(failed_url) + 1) % len(SERVER_URLS)
    if exc is not None:
        logging.warning(f"[!] {failed_url} unavailable ({exc}); trying the next candidate server")
    else:
        logging.warning(f"[!] {failed_url} unavailable; trying the next candidate server")


def request_with_failover(method: str, path: str, **kwargs) -> requests.Response:
    """Try each candidate server in order; raise only when every one failed.

    A 5xx is treated as a failed candidate (the server process may be briefly
    restarting during an auto-update), while a 4xx is a real answer and is
    returned as-is so authentication/contract errors are not masked by failover.
    """
    if not SERVER_URLS:
        raise requests.RequestException("OCRDOCS_SERVER_URL / OCRDOCS_SERVER_URLS is not set")
    last_exc: Optional[BaseException] = None
    for base in _server_order():
        try:
            resp = requests.request(method, f"{base}{path}", **kwargs)
        except requests.RequestException as exc:
            last_exc = exc
            _rotate_server(base, exc)
            continue
        if resp.status_code >= 500:
            last_exc = requests.RequestException(f"{base} returned HTTP {resp.status_code}")
            _rotate_server(base, last_exc)
            continue
        return resp
    raise last_exc if last_exc is not None else requests.RequestException("no candidate server answered")



def claim_job() -> Optional[Dict[str, Any]]:
    """Atomically claims the next queued job, or None if the queue is empty."""
    resp = request_with_failover("GET", "/api/jobs/claim", headers=_headers(), timeout=30)
    if resp.status_code == 204:
        return None
    resp.raise_for_status()
    return resp.json()


def download_job_file(job_id: str, filename: str) -> Path:
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    safe_name = "".join(c for c in filename if c.isalnum() or c in "._-") or "document"
    dest = DOWNLOAD_DIR / f"{job_id}-{safe_name}"
    resp = request_with_failover(
        "GET", f"/api/jobs/{job_id}/file", headers=_headers(), timeout=120, stream=True
    )
    try:
        resp.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in resp.iter_content(chunk_size=1 << 16):
                f.write(chunk)
    finally:
        resp.close()
    return dest


def spool_result(job_id: str, payload: Dict[str, Any]) -> Path:
    """Persist a finished result BEFORE trying to upload it.

    Written to a temporary file and renamed, so a crash mid-write leaves either
    the old state or nothing — never a half-parsed JSON file that would make the
    job unsendable forever. This is what makes a mid-post server restart, host
    rename, or network drop a delay instead of lost OCR work.
    """
    SPOOL_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime())
    final = SPOOL_DIR / f"{stamp}-{job_id}.json"
    tmp = final.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    tmp.replace(final)
    return final


def post_result(job_id: str, payload: Dict[str, Any], spool: bool = True) -> bool:
    """Post a result; on failure keep it in the spool for a later retry.

    Never raises for a transport failure: a finished OCR result is worth more on
    disk than in a traceback. The server's result endpoint is idempotent, so a
    replay of a payload that actually landed is a safe no-op.
    """
    spool_path: Optional[Path] = None
    if spool:
        try:
            spool_path = spool_result(job_id, payload)
        except OSError as exc:
            logging.error(f"[!] Job {job_id}: could not write the result spool: {exc}")
    try:
        resp = request_with_failover(
            "POST", f"/api/jobs/{job_id}/result", headers=_headers(), json=payload, timeout=60
        )
        resp.raise_for_status()
    except requests.RequestException as exc:
        logging.error(f"[-] Job {job_id}: result upload failed ({exc}); kept in the spool for retry")
        return False
    if spool_path is not None:
        try:
            spool_path.unlink(missing_ok=True)
        except OSError:
            pass
    return True


def flush_spool(post: Optional[Any] = None) -> int:
    """Re-send spooled results; returns how many the server accepted.

    `post` is injectable so this is unit-testable without a server; the default
    disables re-spooling (the payload is already on disk).
    """
    if not SPOOL_DIR.is_dir():
        return 0
    sender = post or (lambda job_id, payload: post_result(job_id, payload, spool=False))
    sent = 0
    for path in sorted(SPOOL_DIR.glob("*.json")):
        name = path.name[: -len(".json")]
        _, _, job_id = name.partition("-")
        if not job_id:
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            logging.error(f"[!] unreadable spool file {path.name}; leaving it for inspection")
            continue
        try:
            ok = bool(sender(job_id, payload))
        except Exception as exc:  # a broken sender must not kill the flush loop
            logging.warning(f"[!] spool retry for {job_id} failed: {exc}")
            ok = False
        if ok:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            sent += 1
    return sent


def write_heartbeat(extra: Optional[Dict[str, Any]] = None) -> None:
    """Local liveness/backlog file for the watchdog and an operator.

    Deliberately a local file rather than another network protocol: the server
    already learns liveness from claim polls, so this exists to answer "is the
    worker up, where is it pointed, and is its spool clear?" on the host itself.
    """
    try:
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        payload: Dict[str, Any] = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "host": socket.gethostname(),
            "pid": os.getpid(),
            "servers": SERVER_URLS,
            "spooled": len(list(SPOOL_DIR.glob("*.json"))) if SPOOL_DIR.is_dir() else 0,
        }
        if extra:
            payload.update(extra)
        tmp = HEARTBEAT_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        tmp.replace(HEARTBEAT_PATH)
    except OSError as exc:  # a heartbeat must never take the worker down
        logging.warning(f"[!] heartbeat write failed: {exc}")


def _first_page_image(path: str):
    """Open an image, or render page 1 of a PDF. Returns a PIL image or None."""
    try:
        from PIL import Image

        return Image.open(path)
    except Exception:
        pass
    try:
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(path)
        page = pdf[0]
        return page.render(scale=1.0).to_pil()
    except Exception:
        return None


def make_thumbnail_data_uri(path: str, max_px: int = THUMB_MAX_PX) -> Optional[str]:
    """Small data-URI preview for the UI. Best-effort: never fails the job.

    The worker already has the decoded pixels, so it builds the thumbnail here
    rather than making the Node server grow an image dependency. WebP when the
    Pillow build supports it, JPEG otherwise.
    """
    try:
        im = _first_page_image(path)
        if im is None:
            return None
        if getattr(im, "n_frames", 1) > 1:
            im.seek(0)
        im = im.convert("RGB")
        im.thumbnail((max_px, max_px))
        buf = io.BytesIO()
        try:
            im.save(buf, format="WEBP", quality=70)
            mime = "image/webp"
        except Exception:
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=75)
            mime = "image/jpeg"
        return f"data:{mime};base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception as exc:
        logging.debug(f"[thumb] skipped for {path}: {exc}")
        return None


def post_failure(job_id: str, error: str, local_path: Optional[Path] = None) -> bool:
    """FAILED result; attaches a preview when the downloaded file is still on disk."""
    payload: Dict[str, Any] = {"status": "FAILED", "error": error}
    if local_path is not None:
        thumb = make_thumbnail_data_uri(str(local_path))
        if thumb:
            payload["thumbnail"] = thumb
    return post_result(job_id, payload)


def process_claimed_job(claim: Dict[str, Any]) -> None:
    job = claim["job"]
    document = claim["document"]
    job_id = job["id"]
    logging.info(f"[*] Claimed job {job_id} ({document.get('filename')})")

    try:
        local_path = download_job_file(job_id, document.get("filename", "document"))
    except requests.RequestException as e:
        logging.error(f"[-] Job {job_id}: failed to download original: {e}")
        post_result(job_id, {"status": "FAILED", "error": f"Download failed: {e}"})
        return

    job_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="ocr-job")
    timed_out = False
    try:
        future = job_executor.submit(process_document_multipass, str(local_path), max_passes=MAX_PASSES)
        result = future.result(timeout=JOB_TIMEOUT_SECONDS)
    except FutureTimeoutError:
        timed_out = True
        logging.error(f"[-] Job {job_id}: pipeline exceeded {JOB_TIMEOUT_SECONDS}s job-level timeout, abandoning.")
        post_failure(job_id, f"Pipeline exceeded {JOB_TIMEOUT_SECONDS}s timeout", local_path)
        return
    except Exception as e:
        logging.exception(f"[-] Job {job_id}: pipeline raised an unhandled exception")
        post_failure(job_id, str(e), local_path)
        return
    finally:
        # wait=False: on a timeout above, the underlying call may still be
        # genuinely running (there's no way to force-kill it from Python) --
        # don't block this function's return on it, just let this whole
        # single-use executor be abandoned/orphaned rather than reused.
        job_executor.shutdown(wait=False)
        if timed_out:
            # The orphaned thread from the timeout above may still be
            # genuinely reading local_path (process_document_multipass opens
            # it directly by path, possibly mid-read inside pdfium/PIL).
            # Deleting it here races that read: best case the orphaned call
            # then fails with a spurious file-not-found instead of just
            # finishing pointlessly; worst case (Windows, a still-open
            # handle) the delete itself fails or corrupts the read. Leaking
            # this one file is the safer failure mode -- it's a bounded,
            # log-visible cost, not a silent data race.
            logging.warning(
                f"[!] Job {job_id}: leaving temp file {local_path} in place -- "
                "an orphaned thread from the timeout above may still be reading it."
            )
        else:
            try:
                local_path.unlink(missing_ok=True)
            except Exception as e:
                # Not fatal to the job, but a failed delete on a long-running
                # worker silently leaks disk over time if never logged.
                logging.warning(f"[!] Job {job_id}: failed to remove temp file {local_path}: {e}")

    if result.get("status") != "SUCCESS":
        error = result.get("error", "Unknown pipeline failure")
        logging.warning(f"[!] Job {job_id}: pipeline reported failure: {error}")
        post_failure(job_id, error, local_path)
        return

    payload = {
        "status": "SUCCESS",
        "rawText": result["rawText"],
        "passes": result["passes"],
        "engineUsed": result["engineUsed"],
    }
    if result.get("vlmFields") or result.get("pages"):  # vlm_v2 pipeline only
        payload["pages"] = result.get("pages", [])
        payload["vlmFields"] = result.get("vlmFields", [])
        payload["documentType"] = result.get("documentType", "other")
        payload["review"] = result.get("review", {})
    thumb = make_thumbnail_data_uri(str(local_path))
    if thumb:
        payload["thumbnail"] = thumb
    post_result(job_id, payload)
    logging.info(f"[+] Job {job_id}: complete ({len(result['passes'])} passes run).")


def main() -> None:
    if not SERVER_URLS:
        logging.error("OCRDOCS_SERVER_URL / OCRDOCS_SERVER_URLS is not set.")
        sys.exit(1)
    if not WORKER_TOKEN:
        logging.error("DGX_WORKER_TOKEN is not set.")
        sys.exit(1)

    logging.info(
        f"[*] DGX worker polling {', '.join(SERVER_URLS)} every {POLL_INTERVAL_SECONDS}s "
        f"(max {MAX_PASSES} passes/doc)"
    )
    write_heartbeat({"state": "starting"})
    while True:
        try:
            # Deliver anything the previous cycle could not upload before taking
            # on new work: the queue is shared, so an unflushed spool is a
            # finished job the app is still showing as pending.
            resent = flush_spool()
            if resent:
                logging.info(f"[+] Flushed {resent} spooled result(s) to the server")
            write_heartbeat()
            claim = claim_job()
        except requests.RequestException as e:
            logging.error(f"[-] Claim request failed: {e}")
            write_heartbeat({"state": "server-unreachable"})
            time.sleep(POLL_INTERVAL_SECONDS)
            continue

        if claim is None:
            time.sleep(POLL_INTERVAL_SECONDS)
            continue

        process_claimed_job(claim)


if __name__ == "__main__":
    main()
