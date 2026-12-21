#!/usr/bin/env python3
"""Strict PHI-free health gate for the ocr.local updater.

Fetches /api/health and validates the fields that prove the live server is
serving the expected immutable release with healthy runtime data. Exit 0 only
when all required checks pass; failures emit fixed error labels and never dump
raw health payload values.

Modes:
  deploy  Allow the legitimate `jobs_pending` warning only while jobs are
          actually queued/processing (see server.ts runtimeDataHealth); reject
          every other warning and all degraded data states.
  idle    Require data.status == ok, warnings == [], and jobs queued/processing
          both zero.

No third-party dependencies; stdlib only.
"""
from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.request

KNOWN_TOP_STATUSES = {"ok", "degraded"}
KNOWN_DATA_STATUSES = {"ok", "degraded"}
KNOWN_WARNINGS = {
    "critical_fields_need_review",
    "original_files_missing",
    "medicare_source_missing",
    "medicare_source_not_imported",
    "medicare_metadata_count_mismatch",
    "corpus_reconciliation_empty",
    "jobs_pending",
}


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def evaluate_health(payload, expected_commit: str, mode: str = "deploy") -> dict:
    """Return aggregate verdict + fixed error labels for a decoded health JSON."""
    errors: list[str] = []
    if mode not in ("deploy", "idle"):
        errors.append("invalid_mode")
        mode = "deploy"

    if not isinstance(payload, dict):
        return {
            "ok": False,
            "mode": mode,
            "errors": ["payload_not_object"],
            "status": None,
            "data_status": None,
            "warnings": [],
        }

    status = payload.get("status")
    if status != "ok":
        errors.append("top_status_not_ok")

    if not expected_commit or payload.get("build_commit") != expected_commit:
        errors.append("build_commit_mismatch")

    data = payload.get("data")
    if not isinstance(data, dict):
        errors.append("data_missing")
        data = {}

    data_status = data.get("status")
    if data_status not in ("ok", "degraded"):
        errors.append("data_status_invalid")

    warnings = data.get("warnings")
    if not isinstance(warnings, list) or not all(isinstance(w, str) for w in warnings):
        errors.append("warnings_invalid")
        warnings = []
    raw_warnings = warnings
    warnings = [w if w in KNOWN_WARNINGS else "unexpected_warning" for w in raw_warnings]

    database = data.get("database")
    documents = database.get("documents") if isinstance(database, dict) else None
    if not _is_int(documents) or documents <= 0:
        errors.append("database_documents_missing")

    original_files = data.get("originalFiles")
    missing = original_files.get("missing") if isinstance(original_files, dict) else None
    if not _is_int(missing) or missing != 0:
        errors.append("original_files_missing")

    critical_fields = data.get("criticalFields")
    invalid = critical_fields.get("invalid") if isinstance(critical_fields, dict) else None
    protected_invalid = critical_fields.get("protectedInvalid") if isinstance(critical_fields, dict) else None
    if not _is_int(invalid) or invalid != 0:
        errors.append("critical_fields_invalid")
    if not _is_int(protected_invalid) or protected_invalid != 0:
        errors.append("critical_fields_protected_invalid")

    medicare = data.get("medicare")
    loaded = medicare.get("loaded") if isinstance(medicare, dict) else None
    source_exists = medicare.get("sourceExists") if isinstance(medicare, dict) else None
    patients = medicare.get("patients") if isinstance(medicare, dict) else None
    source_rows = medicare.get("sourceRows") if isinstance(medicare, dict) else None
    if loaded is not True:
        errors.append("medicare_not_loaded")
    if source_exists is not True:
        errors.append("medicare_source_missing")
    if not _is_int(patients) or not _is_int(source_rows) or patients <= 0 or patients != source_rows:
        errors.append("medicare_count_mismatch")

    jobs = data.get("jobs")
    queued = jobs.get("queued") if isinstance(jobs, dict) else None
    processing = jobs.get("processing") if isinstance(jobs, dict) else None
    if not _is_int(queued) or not _is_int(processing) or queued < 0 or processing < 0:
        errors.append("jobs_counts_invalid")
        pending = 0
    else:
        pending = queued + processing

    services = payload.get("services")
    ocr_worker = services.get("ocr_worker") if isinstance(services, dict) else None
    dgx_worker = services.get("dgx_worker") if isinstance(services, dict) else None
    if not (isinstance(ocr_worker, dict) and ocr_worker.get("mode") == "live" and ocr_worker.get("available") is True):
        errors.append("ocr_worker_not_live")
    if not (isinstance(dgx_worker, dict) and dgx_worker.get("mode") == "live" and dgx_worker.get("available") is True):
        errors.append("dgx_worker_not_live")

    resilience = payload.get("resilience")
    if not isinstance(resilience, dict):
        errors.append("resilience_missing")
    else:
        if resilience.get("enabled") is not True:
            errors.append("resilience_disabled")
        if resilience.get("workerPresent") is not True:
            errors.append("resilience_worker_absent")

    if mode == "idle":
        if raw_warnings:
            errors.append("idle_warnings_present")
        if data_status != "ok":
            errors.append("idle_data_status_not_ok")
        if pending != 0:
            errors.append("idle_jobs_pending")
    else:
        if raw_warnings == []:
            if data_status != "ok":
                errors.append("data_status_not_ok")
        elif raw_warnings == ["jobs_pending"]:
            if data_status != "degraded":
                errors.append("data_status_inconsistent")
            if pending <= 0:
                errors.append("jobs_pending_warning_without_jobs")
        else:
            errors.append("unexpected_warnings")
            if data_status != "ok":
                errors.append("data_status_not_ok")

    return {
        "ok": not errors,
        "mode": mode,
        "errors": sorted(set(errors)),
        "status": status if status in KNOWN_TOP_STATUSES else None,
        "data_status": data_status if data_status in KNOWN_DATA_STATUSES else None,
        "warnings": warnings,
    }


def fetch_health(url: str, timeout: float = 4.0):
    request = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "ocrdocs-health-gate/1"},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        if getattr(response, "status", 200) != 200:
            raise ValueError("non-200 health response")
        return json.loads(response.read().decode("utf-8"))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Strict PHI-free health gate for ocr.local")
    parser.add_argument("--url", required=True, help="health URL (e.g. http://127.0.0.1:3000/api/health)")
    parser.add_argument("--expected-commit", required=True, help="expected build_commit string")
    parser.add_argument("--mode", choices=("deploy", "idle"), default="deploy")
    parser.add_argument("--timeout", type=float, default=4.0)
    args = parser.parse_args(argv)
    try:
        payload = fetch_health(args.url, args.timeout)
    except Exception:
        print(
            json.dumps(
                {
                    "ok": False,
                    "mode": args.mode,
                    "errors": ["health_fetch_failed"],
                    "status": None,
                    "data_status": None,
                    "warnings": [],
                },
                sort_keys=True,
            )
        )
        return 1
    verdict = evaluate_health(payload, args.expected_commit, args.mode)
    print(json.dumps(verdict, sort_keys=True))
    return 0 if verdict["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
