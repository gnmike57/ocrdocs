"""Synthetic tests for scripts/queue_image_cleanup.py.

Builds a miniature SQLite + file + sidecar corpus with UUID document ids and
synthetic field values only. Verifies read-only dry-run selection/gates,
aggregate-only output with no PHI-like leaks, protected sidecar scanning
including backup files, manifest writing/loading, and apply on a fixture with
quarantine, backup, exact row deletion, and protected-survivor preservation.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "queue_image_cleanup.py"
SCRIPTS_DIR = REPO / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import queue_image_cleanup as qic  # noqa: E402

DOC_S1_FAIL = "11111111-1111-4111-8111-111111111111"
DOC_S1_EXT = "22222222-2222-4222-8222-222222222222"
DOC_S1_PDF = "33333333-3333-4333-8333-333333333333"
DOC_S2A = "44444444-4444-4444-8444-444444444444"
DOC_S2A_SIDECAR = "55555555-5555-4555-8555-555555555555"
DOC_S2A_BACKUP = "66666666-6666-4666-8666-666666666666"
DOC_S2B = "77777777-7777-4777-8777-777777777777"
DOC_FAIL_OTHER = "88888888-8888-4888-8888-888888888888"
DOC_ASSIGNED = "99999999-9999-4999-8999-999999999999"
QUEUE = [DOC_S1_FAIL, DOC_S1_EXT, DOC_S1_PDF, DOC_S2A, DOC_S2A_SIDECAR, DOC_S2A_BACKUP, DOC_S2B, DOC_FAIL_OTHER]


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _jsonl(rows) -> str:
    return "".join(json.dumps(r) + "\n" for r in rows)


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def build_corpus(tmp_path: Path, *, protect_s1=False, upload_date="2026-09-19T00:00:00Z"):
    db = tmp_path / "app.db"
    data_root = tmp_path / "data"
    originals = tmp_path / "originals"
    for d in (data_root / "thumbs", data_root / "headshots", data_root / "rear_licences" / "assets",
              data_root / "backups", originals):
        d.mkdir(parents=True, exist_ok=True)

    con = sqlite3.connect(db)
    con.executescript(
        """
        create table documents (id text primary key, filename text, original_path text, content_hash text,
            mime_type text, uploaded_at text, status text, user_id text, latest_extraction_id text);
        create table extractions (id text primary key, document_id text, raw_text text, extraction_json text,
            extraction_version integer, created_at text);
        create table fields (id text primary key, extraction_id text, field_name text, field_value text,
            confidence real, source_section text, validated integer, validation_status text,
            corrected_value text, approved integer);
        create table jobs (id text primary key, document_id text, status text, started_at text,
            completed_at text, error text, attempts integer);
        create table corpus_reconciliation (source_hash text primary key, document_id text, source_path text,
            fields_seen integer, fields_inserted integer, fields_updated integer, fields_preserved integer,
            reconciled_at text);
        create table identifier_bboxes (document_id text, identifier_kind text, canonical_value text,
            x real, y real, w real, h real, source text, confidence real, updated_at text,
            primary key(document_id, identifier_kind, canonical_value));
        create table critical_field_audit (field_id text primary key, field_name text, verdict text,
            reason text, checked_at text);
        create table identifier_garbage_audit (field_id text primary key, field_name text, filename text,
            verdict text, reason text, checked_at text);
        create table broker_purge_audit (field_id text primary key, field_name text, filename text,
            verdict text, reason text, checked_at text);
        create table portraits (id integer primary key, document_id text);
        create table medicare_patient_sources (patient_id text, source_file text);
        """
    )

    def add_doc(did, mime, status, content: bytes, *, ext, latest=True, uploaded=upload_date, name_hint="synthetic"):
        p = originals / f"{name_hint}-{did[:8]}{ext}"
        _write(p, content)
        con.execute(
            "insert into documents values (?,?,?,?,?,?,?,?,?)",
            (did, f"secret-{did[:8]}{ext}", str(p), _hash(content), mime, uploaded, status, "u",
             ("ext-" + did) if latest else None),
        )
        return p

    # Stage 1 confirmed failed JPEG and confirmed extracted JPEG.
    s1_fail_path = add_doc(DOC_S1_FAIL, "image/jpeg", "failed", b"failed confirmed image", ext=".jpg", latest=False)
    s1_ext_path = add_doc(DOC_S1_EXT, "image/jpeg", "extracted", b"extracted confirmed image", ext=".jpg")
    s1_pdf_path = add_doc(DOC_S1_PDF, "application/pdf", "failed", b"%PDF-1.4 synthetic", ext=".pdf", latest=False)
    # Stage 2A zero structured fields (placeholder field rows only), plus sidecar-only protected twins.
    s2a_path = add_doc(DOC_S2A, "image/png", "extracted", b"zero field image", ext=".png")
    s2a_side_path = add_doc(DOC_S2A_SIDECAR, "image/png", "extracted", b"sidecar protected image", ext=".png")
    s2a_backup_path = add_doc(DOC_S2A_BACKUP, "image/png", "extracted", b"backup sidecar protected image", ext=".png")
    # Stage 2B has a structured field and must not be selected by stage2a.
    s2b_path = add_doc(DOC_S2B, "image/jpeg", "extracted", b"positive field image", ext=".jpg")
    fail_other_path = add_doc(DOC_FAIL_OTHER, "image/png", "failed", b"non confirmed failed image", ext=".png", latest=False)
    assigned_path = add_doc(DOC_ASSIGNED, "image/jpeg", "extracted", b"assigned image", ext=".jpg")

    # Extractions + fields.
    for did in (DOC_S1_EXT, DOC_S2A, DOC_S2A_SIDECAR, DOC_S2A_BACKUP, DOC_S2B, DOC_ASSIGNED):
        con.execute(
            "insert into extractions values (?,?,?,?,?,?)",
            ("ext-" + did, did, "synthetic raw text", "{}", 1, "2026-09-19T00:00:00Z"),
        )
    field_rows = [
        # stage1 extracted: one non-empty field
        ("f-s1-1", "ext-" + DOC_S1_EXT, "family_name", "SYNTHETIC", 0.9, "", 0, "", "", 0),
        ("f-s1-2", "ext-" + DOC_S1_EXT, "given_names", "", 0.0, "", 0, "", "", 0),
        # stage2A: placeholder empty fields only (including whitespace corrected_value)
        ("f-s2a-1", "ext-" + DOC_S2A, "family_name", "", 0.0, "", 0, "", "   ", 0),
        ("f-s2a-2", "ext-" + DOC_S2A, "given_names", "", 0.0, "", 0, "", "", 0),
        # protected sidecar docs: zero fields as well
        ("f-side-1", "ext-" + DOC_S2A_SIDECAR, "family_name", "", 0.0, "", 0, "", "", 0),
        ("f-backup-1", "ext-" + DOC_S2A_BACKUP, "family_name", "", 0.0, "", 0, "", "", 0),
        # stage2B positive field
        ("f-s2b-1", "ext-" + DOC_S2B, "family_name", "SYNTHETIC", 0.9, "", 0, "", "", 0),
        # assigned
        ("f-assigned-1", "ext-" + DOC_ASSIGNED, "family_name", "SYNTHETIC", 0.9, "", 0, "", "", 0),
    ]
    con.executemany("insert into fields values (?,?,?,?,?,?,?,?,?,?)", field_rows)

    # Jobs.
    for i, did in enumerate([DOC_S1_FAIL, DOC_S1_EXT, DOC_S2A, DOC_S2A_SIDECAR, DOC_S2A_BACKUP, DOC_S2B,
                             DOC_FAIL_OTHER, DOC_ASSIGNED], start=1):
        con.execute("insert into jobs values (?,?,?,?,?,?,?)", (f"job-{i}", did, "failed", "", "", "", 1))

    # Audit rows: selected fields plus pre-existing orphan rows that must survive.
    con.executemany(
        "insert into critical_field_audit values (?,?,?,?,?)",
        [("f-s1-1", "family_name", "ok", "x", "2026-09-19"),
         ("f-s2a-1", "family_name", "ok", "x", "2026-09-19"),
         ("f-s2b-1", "family_name", "ok", "x", "2026-09-19"),
         ("orphan-crit", "family_name", "ok", "x", "2026-09-19")],
    )
    con.executemany(
        "insert into identifier_garbage_audit values (?,?,?,?,?,?)",
        [("f-s1-1", "family_name", "secret-synthetic.jpg", "ok", "x", "2026-09-19"),
         ("orphan-garb", "family_name", "secret-synthetic.jpg", "ok", "x", "2026-09-19")],
    )
    con.executemany(
        "insert into broker_purge_audit values (?,?,?,?,?,?)",
        [("f-s1-1", "family_name", "secret-synthetic.jpg", "ok", "x", "2026-09-19"),
         ("orphan-broker", "family_name", "secret-synthetic.jpg", "ok", "x", "2026-09-19")],
    )

    # Assigned bbox and a protected table row.
    con.execute("insert into identifier_bboxes values (?,?,?,?,?,?,?,?,?,?)",
                (DOC_ASSIGNED, "licence", "SYNTHETIC", 1, 2, 3, 4, "auto", 0.9, "2026-09-19"))
    con.execute("insert into medicare_patient_sources values (?,?)", ("p1", "synthetic.pdf"))

    con.commit()
    con.close()

    # Thumbnails with mixed extensions; stage1 failed gets two extensions.
    _write(data_root / "thumbs" / f"{DOC_S1_FAIL}.webp", b"thumb-s1-webp")
    _write(data_root / "thumbs" / f"{DOC_S1_FAIL}.jpg", b"thumb-s1-jpg")
    _write(data_root / "thumbs" / f"{DOC_S1_EXT}.jpeg", b"thumb-s1-ext-jpeg")
    _write(data_root / "thumbs" / f"{DOC_S2A}.png", b"thumb-s2a-png")
    _write(data_root / "thumbs" / f"{DOC_S2A_SIDECAR}.webp", b"thumb-side")
    _write(data_root / "thumbs" / f"{DOC_S2A_BACKUP}.webp", b"thumb-backup")
    _write(data_root / "thumbs" / f"{DOC_S2B}.webp", b"thumb-s2b-webp")
    _write(data_root / "thumbs" / f"{DOC_ASSIGNED}.webp", b"thumb-assigned")

    # Sidecars: active JSONL references one zero-field doc; a backup file references
    # the other. Both must be protected because scan walks every regular file.
    _write(
        data_root / "headshots" / "index.jsonl",
        _jsonl([{"docId": DOC_S2A_SIDECAR, "identityId": "id1", "headshots": []}]).encode(),
    )
    _write(
        data_root / "headshots" / "index.jsonl.bak",
        _jsonl([{"docId": DOC_S2A_BACKUP, "identityId": "id2", "headshots": []}]).encode(),
    )
    _write(data_root / "rear_licences" / "index.jsonl", b"")
    if protect_s1:
        _write(
            data_root / "rear_licences" / "provenance.jsonl.bak",
            _jsonl([{"documentId": DOC_S1_FAIL, "occurrenceKey": "x"}]).encode(),
        )

    # Evidence: second-look VLM rows; only confirmed=true counts for Stage 1.
    evidence = tmp_path / "ai_verified.jsonl"
    evidence.write_text(
        _jsonl([
            {"id": DOC_S1_FAIL, "confirmed": True},
            {"id": DOC_S1_EXT, "confirmed": True},
            {"id": DOC_S1_PDF, "confirmed": True},
            {"id": DOC_S2A, "confirmed": False},
            {"id": DOC_S2B, "confirmed": False},
            {"id": DOC_ASSIGNED, "confirmed": True},
        ]),
        encoding="utf-8",
    )
    queue_file = tmp_path / "queue.json"
    queue_file.write_text(json.dumps(QUEUE), encoding="utf-8")

    return {
        "db": db,
        "data_root": data_root,
        "originals": originals,
        "evidence": evidence,
        "queue_file": queue_file,
        "paths": {
            "s1_fail": s1_fail_path,
            "s1_ext": s1_ext_path,
            "s1_pdf": s1_pdf_path,
            "s2a": s2a_path,
            "s2a_side": s2a_side_path,
            "s2a_backup": s2a_backup_path,
            "s2b": s2b_path,
            "fail_other": fail_other_path,
            "assigned": assigned_path,
        },
    }


def base_args(corpus, stage="stage1"):
    return [
        "--db", str(corpus["db"]),
        "--data-root", str(corpus["data_root"]),
        "--stage", stage,
        "--evidence", str(corpus["evidence"]),
        "--queue-ids", str(corpus["queue_file"]),
        "--allowed-root", str(corpus["originals"]),
    ]


def run_cli(args):
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, check=False)


def test_dry_run_stage1_selects_confirmed_images_only_and_writes_nothing(tmp_path):
    corpus = build_corpus(tmp_path)
    before = corpus["db"].stat().st_mtime_ns
    manifest = tmp_path / "stage1.manifest.jsonl"
    res = run_cli(base_args(corpus, "stage1") + ["--expected-docs", "2", "--expected-fk-baseline", "0",
                                                 "--manifest-out", str(manifest)])
    assert res.returncode == 0, res.stderr
    report = json.loads(res.stdout)
    assert report["overall_ok"] is True
    assert report["mode"] == "dry_run"
    assert report["selection"]["docs"] == 2
    assert report["selection"]["mimes"] == {"image/jpeg": 2}
    assert report["selection"]["statuses"] == {"extracted": 1, "failed": 1}
    assert report["selection"]["thumbs"] == 3  # .webp + .jpg + .jpeg
    assert report["selection"]["bytes"] == len(b"failed confirmed image") + len(b"extracted confirmed image")
    assert report["selection"]["deps"]["extractions"] == 1
    assert report["selection"]["deps"]["fields"] == 2
    assert report["selection"]["deps"]["critical_field_audit"] == 1
    assert report["selection"]["deps"]["identifier_garbage_audit"] == 1
    assert report["selection"]["deps"]["broker_purge_audit"] == 1
    assert report["selection"]["hash_match"] == 2
    assert report["gates"]["sidecar_protected_zero"]["ok"] is True
    assert report["protected"]["sidecar_docs_in_queue"] == 2  # includes backup-only ref
    assert corpus["db"].stat().st_mtime_ns == before
    assert corpus["paths"]["s1_fail"].exists()
    assert (corpus["data_root"] / "thumbs" / f"{DOC_S1_FAIL}.webp").exists()
    assert list((corpus["data_root"] / "backups").glob("*.db")) == []
    assert manifest.exists()
    if sys.platform != "win32":
        assert oct(manifest.stat().st_mode & 0o777) == "0o600"
    # Aggregate only: no ids, paths, filenames, or field values in output.
    out = res.stdout + res.stderr
    for secret in (DOC_S1_FAIL, DOC_S1_EXT, "failed confirmed image", "secret-", "SYNTHETIC"):
        assert secret not in out
    # Manifest entries hash validates.
    meta, entries, _ = qic.load_manifest(str(manifest))
    assert meta["stage"] == "stage1" and len(entries) == 2


def test_dry_run_stage2a_selects_zero_field_extracted_images_and_excludes_sidecar(tmp_path):
    corpus = build_corpus(tmp_path)
    res = run_cli(base_args(corpus, "stage2a") + ["--expected-docs", "1"])
    assert res.returncode == 0, res.stderr
    report = json.loads(res.stdout)
    assert report["overall_ok"] is True
    assert report["selection"]["docs"] == 1
    assert report["selection"]["statuses"] == {"extracted": 1}
    assert report["selection"]["mimes"] == {"image/png": 1}
    assert report["selection"]["deps"]["fields"] == 2
    assert report["selection"]["deps"]["critical_field_audit"] == 1
    assert report["selection"]["thumbs"] == 1
    assert report["protected"]["sidecar_docs_in_queue"] == 2


def test_dry_run_stage2b_selects_positive_field_extracted_images_and_excludes_sidecar(tmp_path):
    corpus = build_corpus(tmp_path)
    res = run_cli(base_args(corpus, "stage2b") + ["--expected-docs", "1"])
    assert res.returncode == 0, res.stdout + res.stderr
    report = json.loads(res.stdout)
    assert report["overall_ok"] is True
    assert report["selection"]["docs"] == 1
    assert report["selection"]["statuses"] == {"extracted": 1}
    assert report["selection"]["mimes"] == {"image/jpeg": 1}
    assert report["selection"]["deps"]["extractions"] == 1
    assert report["selection"]["deps"]["fields"] == 1
    assert report["selection"]["thumbs"] == 1
    assert report["gates"]["sidecar_protected_zero"]["ok"] is True


def test_dry_run_fails_closed_on_protected_sidecar_in_stage1(tmp_path):
    corpus = build_corpus(tmp_path, protect_s1=True)
    res = run_cli(base_args(corpus, "stage1"))
    assert res.returncode == 1
    report = json.loads(res.stdout)
    assert report["overall_ok"] is False
    assert report["gates"]["sidecar_protected_zero"]["ok"] is False
    assert report["gates"]["sidecar_protected_zero"]["selected_protected"] == 1


def test_dry_run_fails_closed_on_unexpected_hash_mismatch(tmp_path):
    corpus = build_corpus(tmp_path)
    corpus["paths"]["s1_fail"].write_bytes(b"tampered outside known window")
    manifest = tmp_path / "blocked.jsonl"
    res = run_cli(base_args(corpus, "stage1") + ["--manifest-out", str(manifest)])
    assert res.returncode == 1
    report = json.loads(res.stdout)
    assert report["gates"]["hash_integrity"]["ok"] is False
    assert report["gates"]["hash_integrity"]["hash_mismatch_unexpected"] == 1
    assert not manifest.exists()


def test_known_exif_window_mismatch_is_allowed(tmp_path):
    corpus = build_corpus(tmp_path)
    p = corpus["paths"]["s1_fail"]
    p.write_bytes(b"exif baked bytes")
    ts = datetime(2026, 10, 3, 5, 52, 0, tzinfo=timezone.utc).timestamp()
    os.utime(p, (ts, ts))
    res = run_cli(base_args(corpus, "stage1"))
    assert res.returncode == 0, res.stdout + res.stderr
    report = json.loads(res.stdout)
    assert report["gates"]["hash_integrity"]["hash_mismatch_known_exif"] == 1
    assert report["gates"]["hash_integrity"]["hash_mismatch_unexpected"] == 0


def test_dry_run_rejects_outside_allowed_root(tmp_path):
    corpus = build_corpus(tmp_path)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    p = outside / "outside.jpg"
    p.write_bytes(b"outside")
    con = sqlite3.connect(corpus["db"])
    con.execute("update documents set original_path=?, content_hash=? where id=?", (str(p), _hash(b"outside"), DOC_S1_FAIL))
    con.commit()
    con.close()
    res = run_cli(base_args(corpus, "stage1"))
    assert res.returncode == 1
    report = json.loads(res.stdout)
    assert report["gates"]["files_safe"]["outside_allowed_roots"] == 1


class _ApiHandler(BaseHTTPRequestHandler):
    queue_ids = []
    queue_total = 0

    def log_message(self, fmt, *args):  # keep test output clean
        return

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            payload = {"status": "ok", "build_commit": "test", "data": {"jobs": {"queued": 0, "processing": 0}}}
        elif parsed.path == "/api/identities":
            qs = parse_qs(parsed.query)
            offset = int(qs.get("unassigned_offset", ["0"])[0])
            limit = int(qs.get("unassigned_limit", ["500"])[0])
            rows = [{"id": i} for i in self.queue_ids[offset : offset + limit]]
            payload = {
                "unassigned": rows,
                "unassignedHasMore": offset + len(rows) < len(self.queue_ids),
                "unassignedTotal": self.queue_total,
            }
        else:
            self.send_response(404)
            self.end_headers()
            return
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture
def api_server():
    _ApiHandler.queue_ids = list(QUEUE)
    _ApiHandler.queue_total = len(QUEUE)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _ApiHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


def test_apply_dry_run_manifest_then_apply_quarantines_and_deletes_exact_rows(tmp_path, api_server):
    corpus = build_corpus(tmp_path)
    manifest = tmp_path / "stage1.manifest.jsonl"
    dry = run_cli(base_args(corpus, "stage1") + [
        "--api-base", api_server,
        "--manifest-out", str(manifest),
        "--quarantine-dir", str(tmp_path / "q1"),
        "--expected-docs", "2",
    ])
    assert dry.returncode == 0, dry.stdout + dry.stderr
    dry_report = json.loads(dry.stdout)
    assert dry_report["overall_ok"] is True

    # Apply requires explicit maintenance confirmation.
    no_confirm = run_cli(["--apply", "--stage", "stage1", "--manifest", str(manifest), "--api-base", api_server])
    assert no_confirm.returncode == 2
    assert corpus["paths"]["s1_fail"].exists()

    res = run_cli(["--apply", "--maintenance-confirmed", "--stage", "stage1",
                   "--manifest", str(manifest), "--api-base", api_server,
                   "--expected-manifest-sha256", dry_report["manifest_sha256"]])
    assert res.returncode == 0, res.stdout + res.stderr
    report = json.loads(res.stdout)
    assert report["overall_ok"] is True and report["mode"] == "apply"
    assert report["applied"]["documents"] == 2
    assert report["applied"]["removed_rows"]["fields"] == 2
    assert report["applied"]["removed_rows"]["critical_field_audit"] == 1
    assert report["applied"]["removed_rows"]["identifier_garbage_audit"] == 1
    assert report["applied"]["removed_rows"]["broker_purge_audit"] == 1
    assert report["applied"]["moved_files"] == 5
    out = res.stdout + res.stderr
    for secret in (DOC_S1_FAIL, DOC_S1_EXT, "secret-", "SYNTHETIC"):
        assert secret not in out

    # Originals + all-extension thumbnails moved to quarantine, not deleted.
    q = tmp_path / "q1"
    assert (q / "originals" / f"{DOC_S1_FAIL}.jpg").read_bytes() == b"failed confirmed image"
    assert (q / "originals" / f"{DOC_S1_EXT}.jpg").read_bytes() == b"extracted confirmed image"
    assert (q / "thumbs" / f"{DOC_S1_FAIL}.webp").exists()
    assert (q / "thumbs" / f"{DOC_S1_FAIL}.jpg").exists()
    assert (q / "thumbs" / f"{DOC_S1_EXT}.jpeg").exists()
    assert not corpus["paths"]["s1_fail"].exists() and not corpus["paths"]["s1_ext"].exists()
    assert not (corpus["data_root"] / "thumbs" / f"{DOC_S1_FAIL}.webp").exists()
    assert (q / "moves.jsonl").exists()
    if sys.platform != "win32":
        assert oct((q / "moves.jsonl").stat().st_mode & 0o777) == "0o600"

    # DB exact cleanup; survivors remain intact.
    con = sqlite3.connect(corpus["db"])
    try:
        assert con.execute("select count(*) from documents where id in (?,?)", (DOC_S1_FAIL, DOC_S1_EXT)).fetchone()[0] == 0
        assert con.execute("select count(*) from documents where id=?", (DOC_S1_PDF,)).fetchone()[0] == 1  # confirmed PDF is out of image scope
        for did in (DOC_S2A, DOC_S2A_SIDECAR, DOC_S2A_BACKUP, DOC_S2B, DOC_FAIL_OTHER, DOC_ASSIGNED):
            assert con.execute("select count(*) from documents where id=?", (did,)).fetchone()[0] == 1
        assert con.execute("select count(*) from fields where extraction_id='ext-"+DOC_S1_EXT+"'").fetchone()[0] == 0
        assert con.execute("select count(*) from fields where id='f-s2b-1'").fetchone()[0] == 1
        assert con.execute("select count(*) from critical_field_audit where field_id='orphan-crit'").fetchone()[0] == 1
        assert con.execute("select count(*) from identifier_garbage_audit where field_id='orphan-garb'").fetchone()[0] == 1
        assert con.execute("select count(*) from broker_purge_audit where field_id='orphan-broker'").fetchone()[0] == 1
        assert con.execute("select count(*) from identifier_bboxes where document_id=?", (DOC_ASSIGNED,)).fetchone()[0] == 1
        assert con.execute("select count(*) from medicare_patient_sources").fetchone()[0] == 1
    finally:
        con.close()
    backups = list((corpus["data_root"] / "backups").glob("queue-image-cleanup-stage1-*.db"))
    assert len(backups) == 1
    bcon = sqlite3.connect(backups[0])
    try:
        assert bcon.execute("pragma integrity_check").fetchone()[0] == "ok"
        assert bcon.execute("select count(*) from documents where id in (?,?)", (DOC_S1_FAIL, DOC_S1_EXT)).fetchone()[0] == 2
    finally:
        bcon.close()
    # Sidecars untouched.
    assert (corpus["data_root"] / "headshots" / "index.jsonl").exists()
    assert (corpus["data_root"] / "headshots" / "index.jsonl.bak").exists()


def test_offline_apply_uses_queue_snapshot_without_api(tmp_path, api_server):
    corpus = build_corpus(tmp_path)
    manifest = tmp_path / "offline.manifest.jsonl"
    snapshot = tmp_path / "queue_snapshot.json"
    dry = run_cli(base_args(corpus, "stage1") + [
        "--api-base", api_server,
        "--manifest-out", str(manifest),
        "--queue-ids-out", str(snapshot),
        "--quarantine-dir", str(tmp_path / "q-offline"),
    ])
    assert dry.returncode == 0, dry.stdout + dry.stderr
    dry_report = json.loads(dry.stdout)
    assert dry_report["overall_ok"] is True
    assert snapshot.exists()
    if sys.platform != "win32":
        assert oct(snapshot.stat().st_mode & 0o777) == "0o600"
    # Shut the API fixture down: offline apply must not call it.
    res = run_cli([
        "--apply", "--maintenance-confirmed", "--offline-maintenance", "--stage", "stage1",
        "--manifest", str(manifest), "--queue-ids", str(snapshot),
        "--api-base", "http://127.0.0.1:1",
    ])
    assert res.returncode == 0, res.stdout + res.stderr
    report = json.loads(res.stdout)
    assert report["overall_ok"] is True
    assert report["applied"]["offline_maintenance"] is True
    assert report["applied"]["queue_source"] == "offline_snapshot"
    assert report["applied"]["documents"] == 2
    assert not corpus["paths"]["s1_fail"].exists()


def test_apply_refuses_when_live_state_changed_after_dry_run(tmp_path, api_server):
    corpus = build_corpus(tmp_path)
    manifest = tmp_path / "stage1.manifest.jsonl"
    dry = run_cli(base_args(corpus, "stage1") + ["--api-base", api_server, "--manifest-out", str(manifest)])
    assert dry.returncode == 0, dry.stdout + dry.stderr
    # Add an approved field after the manifest was frozen -> must fail pre-flight.
    con = sqlite3.connect(corpus["db"])
    con.execute("insert into fields values (?,?,?,?,?,?,?,?,?,?)",
                ("f-late", "ext-" + DOC_S1_EXT, "family_name", "LATE", 0.9, "", 0, "", "", 1))
    con.commit()
    con.close()
    res = run_cli(["--apply", "--maintenance-confirmed", "--stage", "stage1",
                   "--manifest", str(manifest), "--api-base", api_server])
    assert res.returncode == 2
    assert corpus["paths"]["s1_fail"].exists()
    assert not (tmp_path / "q1").exists()
    backups = list((corpus["data_root"] / "backups").glob("*.db"))
    assert backups == []
    con = sqlite3.connect(corpus["db"])
    try:
        assert con.execute("select count(*) from documents where id in (?,?)", (DOC_S1_FAIL, DOC_S1_EXT)).fetchone()[0] == 2
    finally:
        con.close()


def test_manifest_tamper_is_rejected(tmp_path):
    corpus = build_corpus(tmp_path)
    manifest = tmp_path / "stage1.manifest.jsonl"
    res = run_cli(base_args(corpus, "stage1") + ["--manifest-out", str(manifest)])
    assert res.returncode == 0
    text = manifest.read_text(encoding="utf-8")
    manifest.write_text(text.replace('"status":"failed"', '"status":"extracted"', 1), encoding="utf-8")
    with pytest.raises(qic.CleanupError):
        qic.load_manifest(str(manifest))


def test_restore_quarantined_files_reverses_moves_with_hash_check(tmp_path):
    q = tmp_path / "qrestore"
    target = tmp_path / "moved.bin"
    src = tmp_path / "source.bin"
    target.write_bytes(b"payload")
    src.write_bytes(b"payload")
    journal = tmp_path / "moves.jsonl"
    journal.write_text(json.dumps({"from": str(src), "to": str(target), "sha256": _hash(b"payload")}) + "\n", encoding="utf-8")
    os.unlink(src)
    # move file into quarantine path matching journal
    target.parent.mkdir(parents=True, exist_ok=True)
    assert qic.restore_quarantined_files(str(q), str(journal)) == 1
    assert src.read_bytes() == b"payload" and not target.exists()
