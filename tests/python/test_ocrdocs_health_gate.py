"""Tests for scripts/ocrdocs_health_gate.py (strict deploy/idle health gate)."""
from __future__ import annotations

import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import ocrdocs_health_gate as hg

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "ocrdocs_health_gate.py"
COMMIT = "a" * 40


def ok_payload():
    return {
        "status": "ok",
        "service": "ocrdocs-banking-ocr",
        "build_commit": COMMIT,
        "timestamp": "2026-12-22T00:00:00.000Z",
        "data": {
            "status": "ok",
            "warnings": [],
            "database": {"documents": 10, "byStatus": {"extracted": 8, "failed": 2}},
            "jobs": {"total": 12, "byStatus": {"completed": 12}, "queued": 0, "processing": 0},
            "originalFiles": {"checked": 10, "missing": 0},
            "criticalFields": {"valid": 5, "invalid": 0, "protectedInvalid": 0, "empty": 10},
            "medicare": {
                "sourcePath": "/synthetic/medicare.json",
                "sourceExists": True,
                "sourceBytes": 100,
                "loaded": True,
                "loadedAt": "2026-12-22 00:00:00",
                "patients": 3,
                "sourceRows": 3,
            },
        },
        "services": {
            "ocr_worker": {"available": True, "mode": "live"},
            "dgx_worker": {"available": True, "mode": "live"},
        },
        "resilience": {"enabled": True, "workerPresent": True},
        "secret": "SYNTHETIC_SENTINEL_NOT_TO_PRINT",
    }


def test_idle_ok_payload_passes():
    verdict = hg.evaluate_health(ok_payload(), COMMIT, "idle")
    assert verdict["ok"] is True
    assert verdict["errors"] == []
    assert "SYNTHETIC_SENTINEL_NOT_TO_PRINT" not in json.dumps(verdict)


def test_deploy_allows_only_jobs_pending_when_jobs_are_active():
    payload = ok_payload()
    payload["data"]["status"] = "degraded"
    payload["data"]["warnings"] = ["jobs_pending"]
    payload["data"]["jobs"]["queued"] = 2
    verdict = hg.evaluate_health(payload, COMMIT, "deploy")
    assert verdict["ok"] is True, verdict
    assert verdict["errors"] == []

    # Idle mode must reject the same active-job state.
    idle = hg.evaluate_health(payload, COMMIT, "idle")
    assert idle["ok"] is False
    assert "idle_warnings_present" in idle["errors"]
    assert "idle_jobs_pending" in idle["errors"]


def test_deploy_rejects_jobs_pending_warning_without_pending_jobs():
    payload = ok_payload()
    payload["data"]["status"] = "degraded"
    payload["data"]["warnings"] = ["jobs_pending"]
    verdict = hg.evaluate_health(payload, COMMIT, "deploy")
    assert verdict["ok"] is False
    assert "jobs_pending_warning_without_jobs" in verdict["errors"]


def test_deploy_rejects_critical_fields_and_other_warnings():
    for warning in (
        "critical_fields_need_review",
        "original_files_missing",
        "medicare_source_missing",
        "corpus_reconciliation_empty",
    ):
        payload = ok_payload()
        payload["data"]["status"] = "degraded"
        payload["data"]["warnings"] = [warning]
        verdict = hg.evaluate_health(payload, COMMIT, "deploy")
        assert verdict["ok"] is False, warning
        assert "unexpected_warnings" in verdict["errors"], warning

    payload = ok_payload()
    payload["data"]["status"] = "degraded"
    payload["data"]["warnings"] = ["jobs_pending", "critical_fields_need_review"]
    payload["data"]["jobs"]["processing"] = 1
    verdict = hg.evaluate_health(payload, COMMIT, "deploy")
    assert verdict["ok"] is False
    assert "unexpected_warnings" in verdict["errors"]


def test_top_status_commit_and_payload_shape_rejected():
    payload = ok_payload()
    payload["status"] = "degraded"
    assert hg.evaluate_health(payload, COMMIT, "deploy")["ok"] is False

    payload = ok_payload()
    payload["build_commit"] = "b" * 40
    verdict = hg.evaluate_health(payload, COMMIT, "deploy")
    assert verdict["ok"] is False and "build_commit_mismatch" in verdict["errors"]

    assert hg.evaluate_health([], COMMIT, "deploy")["errors"] == ["payload_not_object"]
    assert hg.evaluate_health(ok_payload(), "", "deploy")["ok"] is False


def test_runtime_data_failures_rejected():
    cases = [
        ("original_files_missing", lambda p: p["data"]["originalFiles"].__setitem__("missing", 2), "original_files_missing"),
        ("critical_fields_invalid", lambda p: p["data"]["criticalFields"].__setitem__("invalid", 5), "critical_fields_invalid"),
        ("critical_fields_protected_invalid", lambda p: p["data"]["criticalFields"].__setitem__("protectedInvalid", 1), "critical_fields_protected_invalid"),
        ("medicare_not_loaded", lambda p: p["data"]["medicare"].__setitem__("loaded", False), "medicare_not_loaded"),
        ("medicare_source_missing", lambda p: p["data"]["medicare"].__setitem__("sourceExists", False), "medicare_source_missing"),
        ("medicare_count_mismatch", lambda p: p["data"]["medicare"].__setitem__("patients", 2), "medicare_count_mismatch"),
        ("database_documents_missing", lambda p: p["data"]["database"].__setitem__("documents", 0), "database_documents_missing"),
    ]
    for label, mutate, error in cases:
        payload = ok_payload()
        mutate(payload)
        verdict = hg.evaluate_health(payload, COMMIT, "deploy")
        assert verdict["ok"] is False, label
        assert error in verdict["errors"], (label, verdict)


def test_services_and_resilience_failures_rejected():
    cases = [
        ("ocr_worker_not_live", lambda p: p["services"]["ocr_worker"].__setitem__("mode", "down")),
        ("dgx_worker_not_live", lambda p: p["services"]["dgx_worker"].__setitem__("available", False)),
        ("resilience_disabled", lambda p: p["resilience"].__setitem__("enabled", False)),
        ("resilience_worker_absent", lambda p: p["resilience"].__setitem__("workerPresent", False)),
        ("resilience_missing", lambda p: p.__setitem__("resilience", None)),
    ]
    for error, mutate in cases:
        payload = ok_payload()
        mutate(payload)
        verdict = hg.evaluate_health(payload, COMMIT, "deploy")
        assert verdict["ok"] is False, error
        assert error in verdict["errors"], (error, verdict)


def test_hidden_sentinel_is_not_emitted_by_errors():
    payload = ok_payload()
    payload["data"]["warnings"] = ["SYNTHETIC_SENTINEL_NOT_TO_PRINT"]
    payload["data"]["status"] = "degraded"
    verdict = hg.evaluate_health(payload, COMMIT, "deploy")
    assert verdict["ok"] is False
    assert "SYNTHETIC_SENTINEL_NOT_TO_PRINT" not in json.dumps(verdict)


class _HealthHandler(BaseHTTPRequestHandler):
    payload = ok_payload()
    status = 200
    raw_body = None

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        body = self.raw_body if self.raw_body is not None else json.dumps(self.payload).encode()
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _serve():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _HealthHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}/api/health"


def test_cli_ok_and_failure_exit_codes_without_sentinel():
    _HealthHandler.payload = ok_payload()
    _HealthHandler.raw_body = None
    _HealthHandler.status = 200
    server, url = _serve()
    try:
        ok = subprocess.run(
            [sys.executable, str(SCRIPT), "--url", url, "--expected-commit", COMMIT, "--mode", "idle"],
            capture_output=True, text=True, check=False,
        )
        assert ok.returncode == 0, ok.stdout + ok.stderr
        body = json.loads(ok.stdout)
        assert body["ok"] is True
        assert "SYNTHETIC_SENTINEL_NOT_TO_PRINT" not in ok.stdout + ok.stderr

        bad = ok_payload()
        bad["data"]["criticalFields"]["invalid"] = 1
        bad["data"]["status"] = "degraded"
        bad["data"]["warnings"] = ["critical_fields_need_review"]
        _HealthHandler.payload = bad
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--url", url, "--expected-commit", COMMIT, "--mode", "deploy"],
            capture_output=True, text=True, check=False,
        )
        assert res.returncode == 1
        verdict = json.loads(res.stdout)
        assert verdict["ok"] is False
        assert "critical_fields_invalid" in verdict["errors"]
        assert "SYNTHETIC_SENTINEL_NOT_TO_PRINT" not in res.stdout + res.stderr
    finally:
        server.shutdown()
        server.server_close()


def test_cli_malformed_json_and_http_error_are_aggregate_failures():
    server, url = _serve()
    try:
        _HealthHandler.raw_body = b"not-json"
        _HealthHandler.status = 200
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--url", url, "--expected-commit", COMMIT],
            capture_output=True, text=True, check=False,
        )
        assert res.returncode == 1
        assert json.loads(res.stdout)["errors"] == ["health_fetch_failed"]
        assert "not-json" not in res.stdout + res.stderr

        _HealthHandler.raw_body = None
        _HealthHandler.payload = ok_payload()
        _HealthHandler.status = 503
        res2 = subprocess.run(
            [sys.executable, str(SCRIPT), "--url", url, "--expected-commit", COMMIT],
            capture_output=True, text=True, check=False,
        )
        assert res2.returncode == 1
        assert json.loads(res2.stdout)["errors"] == ["health_fetch_failed"]
    finally:
        server.shutdown()
        server.server_close()
