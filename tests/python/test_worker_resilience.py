"""Resilience tests for the worker's multi-server failover and durable spool.

`dgx_worker` imports the OCR engine at module import time (torch/cv2/paddle/...),
which is deliberately stubbed here: these tests cover the transport-safety logic
only — no GPU, no engine, no network. `flush_spool` takes an injected sender for
exactly the same reason, so the replay path is provable without a server.
"""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"


@pytest.fixture(scope="module")
def worker():
    stub = types.ModuleType("ocr_spark_engine")
    stub.process_document_multipass = lambda *a, **k: {
        "status": "SUCCESS",
        "rawText": "",
        "passes": [],
        "engineUsed": "stub",
    }
    sys.modules.setdefault("ocr_spark_engine", stub)
    if str(SCRIPTS) not in sys.path:
        sys.path.insert(0, str(SCRIPTS))
    import dgx_worker

    return dgx_worker


def test_parse_server_urls_trims_dedupes_and_accepts_separators(worker):
    w = worker
    assert w.parse_server_urls("http://a:3000/, http://b:3000 ; http://a:3000") == [
        "http://a:3000",
        "http://b:3000",
    ]
    assert w.parse_server_urls("http://one:3000\nhttp://two:3000") == ["http://one:3000", "http://two:3000"]
    assert w.parse_server_urls("") == []


def test_spool_result_is_atomic_and_flush_replays_until_accepted(worker, tmp_path, monkeypatch):
    monkeypatch.setattr(worker, "SPOOL_DIR", tmp_path / "spool")
    path = worker.spool_result("job-1", {"status": "SUCCESS", "rawText": "hello"})
    assert path.is_file()
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["rawText"] == "hello"
    # No stray .tmp files: the rename is the commit point.
    assert list((tmp_path / "spool").glob("*.tmp")) == []

    sent = []

    def sender(job_id, body):
        sent.append((job_id, body["rawText"]))
        return True

    assert worker.flush_spool(post=sender) == 1
    assert sent == [("job-1", "hello")]
    assert list((tmp_path / "spool").glob("*.json")) == []


def test_flush_spool_keeps_payloads_the_server_did_not_accept(worker, tmp_path, monkeypatch):
    monkeypatch.setattr(worker, "SPOOL_DIR", tmp_path / "spool")
    worker.spool_result("job-2", {"status": "SUCCESS", "rawText": "data"})

    assert worker.flush_spool(post=lambda job_id, body: False) == 0
    remaining = list((tmp_path / "spool").glob("*.json"))
    assert len(remaining) == 1, "a rejected payload must stay on disk for the next cycle"

    assert worker.flush_spool(post=lambda job_id, body: True) == 1
    assert list((tmp_path / "spool").glob("*.json")) == []


def test_flush_spool_skips_unreadable_files_without_discarding_them(worker, tmp_path, monkeypatch):
    spool = tmp_path / "spool"
    spool.mkdir()
    monkeypatch.setattr(worker, "SPOOL_DIR", spool)
    (spool / "20260101T000000-job-bad.json").write_text("{not json", encoding="utf-8")

    calls = []
    assert worker.flush_spool(post=lambda job_id, body: calls.append(job_id) or True) == 0
    assert calls == []
    assert (spool / "20260101T000000-job-bad.json").is_file(), "corrupt evidence is kept for inspection"


def test_write_heartbeat_reports_servers_and_spool_backlog(worker, tmp_path, monkeypatch):
    monkeypatch.setattr(worker, "SPOOL_DIR", tmp_path / "spool")
    monkeypatch.setattr(worker, "HEARTBEAT_PATH", tmp_path / "worker-heartbeat.json")
    worker.spool_result("job-3", {"status": "SUCCESS"})

    worker.write_heartbeat({"state": "testing"})
    beat = json.loads((tmp_path / "worker-heartbeat.json").read_text(encoding="utf-8"))
    assert beat["state"] == "testing"
    assert beat["spooled"] == 1
    assert isinstance(beat["pid"], int)
    assert isinstance(beat["servers"], list)
    assert beat["at"].endswith("Z")
