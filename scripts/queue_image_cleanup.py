#!/usr/bin/env python3
"""Quarantine-first cleanup tool for the Unassigned Queue images.

Two explicit stages, each requiring its own dry-run and operator approval:

  stage1  confirmed-irrelevant queue images from the second-look VLM evidence
          (ai_verified.jsonl `confirmed=true`)
  stage2a extracted queue images whose latest extraction has zero non-empty
          structured fields, excluding confirmed-irrelevant and sidecar-
          protected documents
  stage2b extracted queue images with at least one non-empty structured field,
          excluding confirmed-irrelevant and sidecar-protected documents

Default mode is a read-only dry-run. It selects candidates from the live
SQLite database plus evidence/queue endpoints, checks every safety gate, and
prints an aggregate JSON report. With --manifest-out it writes a restricted
(0600) JSONL selection manifest; nothing is moved or deleted.

With --apply --manifest PATH --maintenance-confirmed it consumes ONLY that
frozen manifest: verifies the manifest still matches live state, backs up the
SQLite database, moves originals and thumbnails into a same-filesystem
quarantine folder (never unlinks them), then deletes the selected rows and
their dependent rows in one transaction with exact row-count assertions.
On any pre-flight, move or DB failure it rolls back / restores files.

Privacy contract: stdout is aggregate JSON only (counts, bytes, fixed labels,
pass/fail gates). It never prints document ids, filenames, original paths,
patient names, field values, or raw text. Manifests contain restricted paths
and must stay local, gitignored, and mode 0600.

Examples:

  python queue_image_cleanup.py --db data/app.db --data-root data --stage stage1 \
      --evidence /home/flak3dd/gates_survey/ai_verified.jsonl \
      --expected-docs 1272 --expected-bytes 1153758340 \
      --expected-fk-baseline 4 --manifest-out /tmp/stage1.manifest.jsonl

  python queue_image_cleanup.py --apply --maintenance-confirmed \
      --manifest /tmp/stage1.manifest.jsonl --stage stage1
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

VERSION = 1
STAGES = ("stage1", "stage2a", "stage2b")
DEFAULT_API_BASE = "http://127.0.0.1:3000"
DEFAULT_EVIDENCE = "/home/flak3dd/gates_survey/ai_verified.jsonl"
DEFAULT_ALLOWED_ROOTS = (
    "/home/nick/ocr/parsed",
    "/home/flak3dd/ocrdocs/storage",
    "/home/flak3dd/src/facefusion",
)
REQUIRED_TABLES = (
    "documents",
    "extractions",
    "fields",
    "jobs",
    "corpus_reconciliation",
    "identifier_bboxes",
    "critical_field_audit",
    "identifier_garbage_audit",
    "broker_purge_audit",
)
TARGET_TABLES = (
    "documents",
    "extractions",
    "fields",
    "jobs",
    "corpus_reconciliation",
    "identifier_bboxes",
    "critical_field_audit",
    "identifier_garbage_audit",
    "broker_purge_audit",
)
OTHER_TABLE_CANDIDATES = (
    "portraits",
    "medicare_patients",
    "medicare_patient_sources",
    "medicare_afterpay_use",
    "medicare_index_meta",
    "users",
)
UUID_BYTES_RE = re.compile(rb"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

# Known EXIF-orientation bake from the 2026-10-03 rewrite pass. Mismatches
# outside this signature fail closed.
KNOWN_EXIF_UPLOAD_DATE = "2026-09-19"
KNOWN_EXIF_MIME = "image/jpeg"
KNOWN_EXIF_START = datetime(2026, 10, 3, 5, 50, 0, tzinfo=timezone.utc)
KNOWN_EXIF_END = datetime(2026, 10, 3, 5, 54, 0, tzinfo=timezone.utc)

# Row-count targets and gates use fixed labels only.
DEP_TABLES = (
    "extractions",
    "fields",
    "jobs",
    "corpus_reconciliation",
    "identifier_bboxes",
    "critical_field_audit",
    "identifier_garbage_audit",
    "broker_purge_audit",
    "portraits",
)


class CleanupError(Exception):
    """Fatal pre-flight or apply error; never carries a document id or path."""


def chunks(seq, size=500):
    seq = list(seq)
    for i in range(0, len(seq), size):
        yield seq[i : i + size]


def marks(items):
    return ",".join("?" * len(items))


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm(path: str) -> str:
    return os.path.normcase(os.path.realpath(path))


def is_under(path: str, roots) -> bool:
    real = norm(path)
    for root in roots:
        r = norm(root)
        if real == r or real.startswith(r + os.sep):
            return True
    return False


def nearest_existing_dir(path: str) -> str:
    cur = os.path.abspath(path)
    while cur and not os.path.isdir(cur):
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return cur if os.path.isdir(cur) else os.path.abspath(os.sep)


def fetch_json(url: str, timeout: int = 120):
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_queue_ids(api_base: str):
    """Fetch every id in the Identities Unassigned Queue, checking the total."""
    base = api_base.rstrip("/")
    ids = set()
    total = None
    offset = 0
    for _ in range(10000):
        url = f"{base}/api/identities?unassigned_limit=500&unassigned_offset={offset}"
        payload = fetch_json(url)
        rows = payload.get("unassigned") or []
        if "unassignedTotal" in payload and payload["unassignedTotal"] is not None:
            total = int(payload["unassignedTotal"])
        for row in rows:
            did = row.get("id")
            if isinstance(did, str) and did:
                ids.add(did)
        if not rows or not payload.get("unassignedHasMore"):
            break
        offset += len(rows)
    else:
        raise CleanupError("queue api pagination did not terminate")
    if total is not None and len(ids) != total:
        raise CleanupError("queue api total does not match paged ids")
    return ids, (total if total is not None else len(ids))


def fetch_health(api_base: str):
    base = api_base.rstrip("/")
    payload = fetch_json(f"{base}/api/health", timeout=30)
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    jobs = data.get("jobs") if isinstance(data.get("jobs"), dict) else {}
    status = payload.get("status")
    queued = jobs.get("queued")
    processing = jobs.get("processing")
    ok = status == "ok" and queued == 0 and processing == 0
    return {
        "ok": bool(ok),
        "status": status,
        "queued": queued,
        "processing": processing,
        "build_commit": payload.get("build_commit"),
    }


def load_queue_file(path: str):
    with open(path, encoding="utf-8") as fh:
        rows = json.load(fh)
    if not isinstance(rows, list) or not all(isinstance(x, str) and x for x in rows):
        raise CleanupError("queue ids file must be a JSON array of id strings")
    return set(rows), len(set(rows))


def load_docs(con):
    rows = con.execute(
        "select id, filename, original_path, content_hash, mime_type, uploaded_at, status, latest_extraction_id from documents"
    ).fetchall()
    docs = {}
    for did, filename, op, content_hash, mime, uploaded, status, latest in rows:
        docs[did] = {
            "id": did,
            "filename": filename or "",
            "original_path": op or "",
            "content_hash": content_hash or "",
            "mime_type": (mime or "").lower(),
            "uploaded_at": uploaded or "",
            "status": status or "",
            "latest_extraction_id": latest,
        }
    return docs


def load_verified(path: str):
    if not path or not os.path.isfile(path):
        raise CleanupError("evidence file missing")
    sha = sha256_file(path)
    confirmed = set()
    rows = 0
    malformed = 0
    duplicate_conflicts = 0
    seen = {}
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if not line.strip():
                continue
            rows += 1
            try:
                rec = json.loads(line)
            except Exception:
                malformed += 1
                continue
            if not isinstance(rec, dict):
                malformed += 1
                continue
            did = rec.get("id")
            val = rec.get("confirmed")
            if not isinstance(did, str) or not did or not isinstance(val, bool):
                malformed += 1
                continue
            if did in seen and seen[did] != val:
                duplicate_conflicts += 1
            seen[did] = val
            if val is True:
                confirmed.add(did)
    return {
        "sha256": sha,
        "rows": rows,
        "malformed": malformed,
        "duplicate_conflicts": duplicate_conflicts,
        "confirmed": confirmed,
    }


def scan_protected_sidecars(data_root: str, known_ids):
    """Scan EVERY regular file under headshots/ and rear_licences/ (including
    backups and assets) for document UUID tokens. Returns protected ids, the
    file count, and a deterministic tree hash so apply can assert no change."""
    id_by_lower = {i.lower(): i for i in known_ids}
    protected = set()
    entries = []
    file_count = 0
    for sub in ("headshots", "rear_licences"):
        base = os.path.join(data_root, sub)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames.sort()
            for fn in sorted(filenames):
                p = os.path.join(dirpath, fn)
                if os.path.islink(p) or not os.path.isfile(p):
                    continue
                try:
                    with open(p, "rb") as fh:
                        data = fh.read()
                except OSError:
                    continue
                file_count += 1
                toks = {m.group(0).decode("ascii").lower() for m in UUID_BYTES_RE.finditer(data)}
                for tok in toks:
                    did = id_by_lower.get(tok)
                    if did:
                        protected.add(did)
                rel = os.path.relpath(p, data_root).replace(os.sep, "/")
                entries.append(f"{rel}\t{len(data)}\t{sha256_bytes(data)}\n")
    tree_hash = sha256_bytes("".join(sorted(entries)).encode("utf-8"))
    return protected, file_count, tree_hash


def scan_thumbs(data_root: str):
    root = os.path.join(data_root, "thumbs")
    by_stem = collections.defaultdict(list)
    if not os.path.isdir(root):
        return by_stem
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for fn in sorted(filenames):
            p = os.path.join(dirpath, fn)
            stem = os.path.splitext(fn)[0]
            by_stem[stem].append(p)
    return by_stem


def nonempty_latest_field_map(con):
    """Map document id -> count of non-empty fields on its latest extraction,
    for extracted image documents (all other docs default to 0 where needed)."""
    counts = collections.Counter()
    rows = con.execute(
        "select d.id, f.corrected_value, f.field_value "
        "from documents d join fields f on f.extraction_id = d.latest_extraction_id "
        "where d.status = 'extracted' and lower(coalesce(d.mime_type, '')) like 'image/%'"
    )
    for did, corrected, value in rows:
        val = corrected if (corrected is not None and str(corrected).strip()) else value
        if val is not None and str(val).strip():
            counts[did] += 1
    return counts


def latest_valid_extracted_image_ids(con):
    rows = con.execute(
        "select d.id from documents d join extractions e on e.id = d.latest_extraction_id "
        "where d.status = 'extracted' and lower(coalesce(d.mime_type, '')) like 'image/%'"
    )
    return {r[0] for r in rows}


def table_exists(con, name: str) -> bool:
    return con.execute("select 1 from sqlite_master where type='table' and name=?", (name,)).fetchone() is not None


def table_counts(con, names):
    out = {}
    for name in names:
        if table_exists(con, name):
            out[name] = con.execute(f'select count(*) from "{name}"').fetchone()[0]
    return out


def integrity_ok(con) -> bool:
    return con.execute("pragma integrity_check").fetchone()[0] == "ok"


def fk_violation_count(con) -> int:
    return len(con.execute("pragma foreign_key_check").fetchall())


def audit_orphan_counts(con):
    out = {}
    for table in ("critical_field_audit", "identifier_garbage_audit", "broker_purge_audit"):
        total = con.execute(f'select count(*) from "{table}"').fetchone()[0]
        matched = con.execute(
            f'select count(*) from "{table}" a join fields f on f.id = a.field_id '
            "join extractions e on e.id = f.extraction_id"
        ).fetchone()[0]
        out[table] = total - matched
    return out


def _group_by_doc(con, ids, sql):
    out = collections.Counter()
    for chunk in chunks(ids):
        q = sql.format(marks=marks(chunk))
        for did, cnt in con.execute(q, chunk):
            out[did] += cnt
    return out


def deps_maps(con, ids):
    ids = list(ids)
    maps = {}
    maps["extractions"] = _group_by_doc(
        con, ids, "select document_id, count(*) from extractions where document_id in ({marks}) group by document_id"
    )
    maps["fields"] = _group_by_doc(
        con,
        ids,
        "select e.document_id, count(*) from fields f join extractions e on e.id = f.extraction_id "
        "where e.document_id in ({marks}) group by e.document_id",
    )
    maps["jobs"] = _group_by_doc(
        con, ids, "select document_id, count(*) from jobs where document_id in ({marks}) group by document_id"
    )
    maps["corpus_reconciliation"] = _group_by_doc(
        con,
        ids,
        "select document_id, count(*) from corpus_reconciliation where document_id in ({marks}) group by document_id",
    )
    maps["identifier_bboxes"] = _group_by_doc(
        con,
        ids,
        "select document_id, count(*) from identifier_bboxes where document_id in ({marks}) group by document_id",
    )
    for table in ("critical_field_audit", "identifier_garbage_audit", "broker_purge_audit"):
        maps[table] = _group_by_doc(
            con,
            ids,
            f'select e.document_id, count(*) from "{table}" a join fields f on f.id = a.field_id '
            "join extractions e on e.id = f.extraction_id where e.document_id in ({marks}) group by e.document_id",
        )
    approved = set()
    for chunk in chunks(ids):
        q = (
            "select distinct e.document_id from fields f join extractions e on e.id = f.extraction_id "
            f"where e.document_id in ({marks(chunk)}) and (f.approved = 1 or "
            "(f.corrected_value is not null and trim(f.corrected_value) != ''))"
        )
        for (did,) in con.execute(q, chunk):
            approved.add(did)
    maps["approved_or_corrected_docs"] = approved
    if table_exists(con, "portraits"):
        maps["portraits"] = _group_by_doc(
            con, ids, "select document_id, count(*) from portraits where document_id in ({marks}) group by document_id"
        )
    else:
        maps["portraits"] = collections.Counter()
    return maps


def broken_latest_count(con, ids):
    total = 0
    for chunk in chunks(ids):
        total += con.execute(
            "select count(*) from documents d left join extractions e on e.id = d.latest_extraction_id "
            f"where d.id in ({marks(chunk)}) and ("
            "(d.status = 'extracted' and (d.latest_extraction_id is null or e.id is null)) or "
            "(d.status != 'extracted' and d.latest_extraction_id is not null))",
            chunk,
        ).fetchone()[0]
    return total


def select_candidates(con, queue_ids, docs, verified_ids, protected_ids, stage):
    queue_in_db = {i for i in queue_ids if i in docs}
    if stage == "stage1":
        selected = {
            i
            for i in queue_in_db
            if docs[i]["mime_type"].startswith("image/") and i in verified_ids
        }
        return selected, {}
    if stage in ("stage2a", "stage2b"):
        nonempty = nonempty_latest_field_map(con)
        valid_latest = latest_valid_extracted_image_ids(con)
        common = {
            i
            for i in queue_in_db
            if docs[i]["mime_type"].startswith("image/")
            and docs[i]["status"] == "extracted"
            and i in valid_latest
            and i not in verified_ids
            and i not in protected_ids
        }
        if stage == "stage2a":
            selected = {i for i in common if nonempty.get(i, 0) == 0}
        else:
            selected = {i for i in common if nonempty.get(i, 0) > 0}
        return selected, {"nonempty": nonempty, "valid_latest": valid_latest}
    raise CleanupError("unknown stage")


def is_known_exif_mismatch(doc, mtime_ts: float) -> bool:
    if doc.get("mime_type") != KNOWN_EXIF_MIME:
        return False
    if not str(doc.get("uploaded_at") or "").startswith(KNOWN_EXIF_UPLOAD_DATE):
        return False
    dt = datetime.fromtimestamp(mtime_ts, timezone.utc)
    return KNOWN_EXIF_START <= dt <= KNOWN_EXIF_END


def add_gate(gates, name, ok, **details):
    rec = {"ok": bool(ok)}
    rec.update(details)
    gates[name] = rec


def build_entries(con, selected, docs, thumbs_by_stem, allowed_roots, gates, audit_data):
    """Inspect every selected document/thumbnail file and build restricted
    manifest entries plus aggregate-only gate details."""
    entries = []
    total_bytes = 0
    thumb_files = 0
    thumb_bytes = 0
    hash_match = 0
    hash_known = 0
    hash_unexpected = 0
    missing = 0
    not_regular = 0
    symlinks = 0
    outside = 0
    zero_bytes = 0
    thumb_symlinks = 0
    thumb_missing = 0
    thumb_outside = 0
    mtimes = []
    thumbs_root = os.path.join(audit_data["data_root"], "thumbs")
    for did in sorted(selected):
        row = docs.get(did)
        if not row:
            missing += 1
            continue
        src = row["original_path"]
        if not src or not os.path.lexists(src):
            missing += 1
            continue
        if os.path.islink(src):
            symlinks += 1
            continue
        if not os.path.isfile(src):
            not_regular += 1
            continue
        if not is_under(src, allowed_roots):
            outside += 1
        try:
            st = os.stat(src)
            size = st.st_size
            mtime = st.st_mtime
            current_hash = sha256_file(src)
        except OSError:
            missing += 1
            continue
        if size == 0:
            zero_bytes += 1
        stored = (row.get("content_hash") or "").strip().lower()
        if stored and current_hash == stored:
            hash_match += 1
        elif is_known_exif_mismatch(row, mtime):
            hash_known += 1
        else:
            hash_unexpected += 1
        total_bytes += size
        mtimes.append(mtime)
        thumb_records = []
        for tp in sorted(thumbs_by_stem.get(did, [])):
            if os.path.islink(tp):
                thumb_symlinks += 1
                continue
            if not os.path.isfile(tp):
                thumb_missing += 1
                continue
            if not (is_under(tp, [thumbs_root]) or os.path.normcase(os.path.abspath(tp)).startswith(
                os.path.normcase(os.path.abspath(thumbs_root)) + os.sep
            )):
                thumb_outside += 1
            try:
                tsize = os.path.getsize(tp)
                thash = sha256_file(tp)
            except OSError:
                thumb_missing += 1
                continue
            thumb_records.append(
                {"path": os.path.abspath(tp), "name": os.path.basename(tp), "size": tsize, "sha256": thash}
            )
            thumb_files += 1
            thumb_bytes += tsize
        deps = {}
        for key in DEP_TABLES:
            deps[key] = int(audit_data["dep_maps"].get(key, {}).get(did, 0))
        deps["approved_or_corrected"] = 1 if did in audit_data["approved_docs"] else 0
        entries.append(
            {
                "kind": "document",
                "id": did,
                "status": row["status"],
                "mime": row["mime_type"],
                "size": size,
                "uploaded_at": row["uploaded_at"],
                "original_path": os.path.abspath(src),
                "stored_hash": stored,
                "current_sha256": current_hash,
                "mtime_utc": datetime.fromtimestamp(mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "thumbs": thumb_records,
                "deps": deps,
            }
        )
    add_gate(
        gates,
        "files_safe",
        missing == 0 and not_regular == 0 and symlinks == 0 and outside == 0 and zero_bytes == 0,
        missing=missing,
        not_regular=not_regular,
        symlinks=symlinks,
        outside_allowed_roots=outside,
        zero_byte=zero_bytes,
    )
    add_gate(
        gates,
        "thumbs_safe",
        thumb_symlinks == 0 and thumb_missing == 0 and thumb_outside == 0,
        thumbnails=thumb_files,
        thumb_bytes=thumb_bytes,
        symlinks=thumb_symlinks,
        missing=thumb_missing,
        outside_thumb_root=thumb_outside,
    )
    add_gate(
        gates,
        "hash_integrity",
        hash_unexpected == 0 and hash_match + hash_known == len(entries),
        hash_match=hash_match,
        hash_mismatch_known_exif=hash_known,
        hash_mismatch_unexpected=hash_unexpected,
    )
    return entries, {
        "bytes": total_bytes,
        "thumbs": thumb_files,
        "thumb_bytes": thumb_bytes,
        "hash_match": hash_match,
        "hash_mismatch_known_exif": hash_known,
        "hash_mismatch_unexpected": hash_unexpected,
    }


def _sum_deps(entries):
    sums = {k: 0 for k in DEP_TABLES}
    sums["approved_or_corrected_docs"] = 0
    for e in entries:
        for k in DEP_TABLES:
            sums[k] += int(e.get("deps", {}).get(k, 0))
        sums["approved_or_corrected_docs"] += int(e.get("deps", {}).get("approved_or_corrected", 0))
    return sums


def _aggregate_counts(selected, docs, entries):
    mime = collections.Counter()
    status = collections.Counter()
    uploads = collections.Counter()
    for did in selected:
        row = docs.get(did, {})
        mime[row.get("mime_type") or "unknown"] += 1
        status[row.get("status") or "unknown"] += 1
        uploads[str(row.get("uploaded_at") or "")[:10]] += 1
    return {
        "docs": len(entries),
        "bytes": sum(int(e["size"]) for e in entries),
        "mimes": dict(sorted(mime.items())),
        "statuses": dict(sorted(status.items())),
        "uploads": dict(sorted(uploads.items())),
        "thumbs": sum(len(e["thumbs"]) for e in entries),
        "thumb_bytes": sum(int(t["size"]) for e in entries for t in e["thumbs"]),
        "hash_match": 0,
        "hash_mismatch_known_exif": 0,
        "hash_mismatch_unexpected": 0,
        "deps": _sum_deps(entries),
    }


def write_queue_snapshot(path: str, ids):
    """Write a restricted (0600) JSON array of queue document ids for offline
    maintenance apply. Contains identifiers only; never printed."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if os.path.exists(path):
        raise CleanupError("queue snapshot output already exists; refusing to overwrite")
    payload = (json.dumps(sorted(ids)) + "\n").encode("utf-8")
    tmp = f"{path}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
    return sha256_bytes(payload)


def write_manifest(path: str, meta: dict, entries):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if os.path.exists(path):
        raise CleanupError("manifest output already exists; refusing to overwrite")
    doc_bytes = "".join(
        json.dumps(e, sort_keys=True, separators=(",", ":")) + "\n" for e in entries
    ).encode("utf-8")
    meta = dict(meta)
    meta["kind"] = "meta"
    meta["version"] = VERSION
    meta["documents_sha256"] = sha256_bytes(doc_bytes)
    meta["manifest_entries"] = len(entries)
    meta_line = (json.dumps(meta, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    full = meta_line + doc_bytes
    tmp = f"{path}.tmp.{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(full)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
    return sha256_bytes(full), meta


def load_manifest(path: str):
    with open(path, "rb") as fh:
        raw = fh.read()
    lines = raw.splitlines(keepends=True)
    if not lines:
        raise CleanupError("manifest is empty")
    try:
        meta = json.loads(lines[0].decode("utf-8"))
    except Exception as exc:
        raise CleanupError("manifest metadata is not valid JSON") from exc
    if not isinstance(meta, dict) or meta.get("kind") != "meta" or meta.get("version") != VERSION:
        raise CleanupError("manifest metadata is invalid")
    entries = []
    rest = b"".join(lines[1:])
    try:
        for line in lines[1:]:
            if not line.strip():
                continue
            rec = json.loads(line.decode("utf-8"))
            if not isinstance(rec, dict) or rec.get("kind") != "document" or not isinstance(rec.get("id"), str):
                raise CleanupError("manifest document entry is invalid")
            entries.append(rec)
    except CleanupError:
        raise
    except Exception as exc:
        raise CleanupError("manifest document entry is not valid JSON") from exc
    if sha256_bytes(rest) != meta.get("documents_sha256"):
        raise CleanupError("manifest entries hash mismatch")
    if len(entries) != meta.get("manifest_entries"):
        raise CleanupError("manifest entry count mismatch")
    return meta, entries, sha256_bytes(raw)


def run_dry_run(args):
    if not os.path.isfile(args.db):
        raise CleanupError("database not found")
    if not os.path.isdir(args.data_root):
        raise CleanupError("data root not found")
    allowed_roots = tuple(args.allowed_root) if args.allowed_root else DEFAULT_ALLOWED_ROOTS
    evidence_path = args.evidence or DEFAULT_EVIDENCE
    quarantine_dir = os.path.abspath(
        args.quarantine_dir
        or os.path.join(os.path.dirname(os.path.abspath(args.data_root)), "quarantine", f"queue-image-cleanup-{args.stage}")
    )
    backup_dir = os.path.abspath(args.backup_dir or os.path.join(args.data_root, "backups"))

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    con.execute("pragma query_only=on")
    try:
        missing_tables = [t for t in REQUIRED_TABLES if not table_exists(con, t)]
        if missing_tables:
            raise CleanupError("required database table missing")
        all_ids = {r[0] for r in con.execute("select id from documents")}
        docs = load_docs(con)
        evidence = load_verified(evidence_path)
        protected_ids, protected_files, protected_tree_hash = scan_protected_sidecars(args.data_root, all_ids)
        thumbs_by_stem = scan_thumbs(args.data_root)

        health = None
        if args.queue_ids:
            queue_ids, queue_total = load_queue_file(args.queue_ids)
        else:
            api_base = args.api_base or DEFAULT_API_BASE
            queue_ids, queue_total = fetch_queue_ids(api_base)
            health = fetch_health(api_base)

        selected, sel_aux = select_candidates(con, queue_ids, docs, evidence["confirmed"], protected_ids, args.stage)
        selected = {i for i in selected if i in docs}

        dep_maps = deps_maps(con, selected)
        approved_docs = dep_maps["approved_or_corrected_docs"]
        audit_data = {
            "data_root": args.data_root,
            "dep_maps": dep_maps,
            "approved_docs": approved_docs,
        }
        gates = {}
        entries, file_stats = build_entries(
            con, selected, docs, thumbs_by_stem, allowed_roots, gates, audit_data
        )
        counts = _aggregate_counts(selected, docs, entries)
        counts.update(
            {
                "hash_match": file_stats["hash_match"],
                "hash_mismatch_known_exif": file_stats["hash_mismatch_known_exif"],
                "hash_mismatch_unexpected": file_stats["hash_mismatch_unexpected"],
            }
        )
        deps = counts["deps"]

        # Selection/identity gates.
        add_gate(
            gates,
            "selected_nonempty",
            len(entries) > 0,
            docs=len(entries),
            bytes=counts["bytes"],
        )
        add_gate(
            gates,
            "selected_images_only",
            all(e["mime"].startswith("image/") for e in entries),
        )
        if args.stage == "stage2a":
            add_gate(
                gates,
                "selected_extracted_zero_fields",
                all(e["status"] == "extracted" for e in entries)
                and sum(1 for i in selected if sel_aux["nonempty"].get(i, 0) != 0) == 0,
            )
            add_gate(
                gates,
                "selected_not_confirmed",
                len(selected & evidence["confirmed"]) == 0,
            )
        elif args.stage == "stage2b":
            add_gate(
                gates,
                "selected_extracted_positive_fields",
                all(e["status"] == "extracted" for e in entries)
                and sum(1 for i in selected if sel_aux["nonempty"].get(i, 0) <= 0) == 0,
            )
            add_gate(
                gates,
                "selected_not_confirmed",
                len(selected & evidence["confirmed"]) == 0,
            )
        else:
            add_gate(
                gates,
                "selected_confirmed_irrelevant",
                all(i in evidence["confirmed"] for i in selected),
            )
        add_gate(
            gates,
            "selected_in_queue",
            all(i in queue_ids for i in selected),
            queue_total=queue_total,
            queue_docs_in_db=len({i for i in queue_ids if i in docs}),
        )
        if args.expected_queue_total is not None:
            add_gate(
                gates,
                "expected_queue_total",
                len(queue_ids) == args.expected_queue_total,
                expected=args.expected_queue_total,
                actual=len(queue_ids),
            )
        if args.expected_docs is not None:
            add_gate(
                gates,
                "expected_selected_docs",
                len(entries) == args.expected_docs,
                expected=args.expected_docs,
                actual=len(entries),
            )
        if args.expected_bytes is not None:
            add_gate(
                gates,
                "expected_selected_bytes",
                counts["bytes"] == args.expected_bytes,
                expected=args.expected_bytes,
                actual=counts["bytes"],
            )
        if health is not None:
            add_gate(gates, "health_idle", health["ok"], status=health["status"],
                     queued=health["queued"], processing=health["processing"])
        add_gate(gates, "evidence_valid", evidence["malformed"] == 0 and evidence["duplicate_conflicts"] == 0,
                 rows=evidence["rows"], confirmed=len(evidence["confirmed"]),
                 malformed=evidence["malformed"], duplicate_conflicts=evidence["duplicate_conflicts"])
        if args.expected_fk_baseline is not None:
            fk_base = fk_violation_count(con)
            add_gate(gates, "fk_baseline", fk_base == args.expected_fk_baseline,
                     expected=args.expected_fk_baseline, baseline=fk_base)
        else:
            fk_base = fk_violation_count(con)
        add_gate(gates, "db_integrity", integrity_ok(con))
        add_gate(gates, "sidecar_protected_zero", len(selected & protected_ids) == 0,
                 selected_protected=len(selected & protected_ids),
                 protected_queue_docs=len(protected_ids & queue_ids),
                 protected_files=protected_files)
        add_gate(gates, "identifier_bboxes_zero", deps["identifier_bboxes"] == 0,
                 rows=deps["identifier_bboxes"])
        if args.stage == "stage2b":
            add_gate(gates, "corpus_reconciliation_in_scope", True,
                     rows=deps["corpus_reconciliation"])
        else:
            add_gate(gates, "corpus_reconciliation_zero", deps["corpus_reconciliation"] == 0,
                     rows=deps["corpus_reconciliation"])
        add_gate(gates, "approved_or_corrected_zero", deps["approved_or_corrected_docs"] == 0,
                 docs=deps["approved_or_corrected_docs"])
        add_gate(gates, "portraits_zero", deps["portraits"] == 0, rows=deps["portraits"])
        broken = broken_latest_count(con, selected)
        add_gate(gates, "broken_latest_pointers_zero", broken == 0, broken=broken)

        # Quarantine / backup filesystem gates (no dirs created in dry-run).
        q_parent = nearest_existing_dir(quarantine_dir)
        q_dev = os.stat(q_parent).st_dev
        q_writable = os.access(q_parent, os.W_OK)
        origins_fs_mismatch = 0
        for e in entries:
            p = e["original_path"]
            if os.path.exists(p):
                try:
                    if os.stat(p).st_dev != q_dev:
                        origins_fs_mismatch += 1
                except OSError:
                    pass
            for t in e["thumbs"]:
                try:
                    if os.stat(t["path"]).st_dev != q_dev:
                        origins_fs_mismatch += 1
                except OSError:
                    pass
        add_gate(gates, "quarantine_same_filesystem", origins_fs_mismatch == 0,
                 mismatched_paths=origins_fs_mismatch)
        add_gate(gates, "quarantine_writable", q_writable)
        closest = nearest_existing_dir(backup_dir)
        db_size = os.path.getsize(args.db)
        need = counts["bytes"] + counts["thumb_bytes"] + db_size
        try:
            free = shutil.disk_usage(closest).free
        except OSError:
            free = 0
        add_gate(gates, "backup_space_available", os.access(closest, os.W_OK) and free >= need + (64 << 20),
                 free_bytes=free, required_bytes=need + (64 << 20), db_bytes=db_size)

        if args.manifest_out:
            add_gate(gates, "manifest_output_creatable", not os.path.exists(args.manifest_out) and
                     os.access(nearest_existing_dir(args.manifest_out), os.W_OK))
        if args.queue_ids_out:
            add_gate(gates, "queue_snapshot_output_creatable", not os.path.exists(args.queue_ids_out) and
                     os.access(nearest_existing_dir(args.queue_ids_out), os.W_OK))

        overall_ok = all(g["ok"] for g in gates.values())
        snapshot_sha = None
        if args.queue_ids_out and overall_ok:
            snapshot_sha = write_queue_snapshot(args.queue_ids_out, queue_ids)
        report = {
            "mode": "dry_run",
            "stage": args.stage,
            "overall_ok": overall_ok,
            "gates": gates,
            "selection": counts,
            "protected": {
                "sidecar_files": protected_files,
                "sidecar_docs_in_db": len(protected_ids),
                "sidecar_docs_in_queue": len(protected_ids & queue_ids),
                "tree_sha256": protected_tree_hash,
            },
            "queue_api_total": queue_total,
            "documents_total": len(docs),
            "baseline_table_counts": table_counts(con, TARGET_TABLES + OTHER_TABLE_CANDIDATES),
            "audit_orphans": audit_orphan_counts(con),
            "fk_baseline": fk_base,
            "evidence_sha256": evidence["sha256"],
            "evidence_rows": evidence["rows"],
            "evidence_confirmed": len(evidence["confirmed"]),
            "quarantine_dir": quarantine_dir,
            "backup_dir": backup_dir,
            "queue_ids_snapshot_sha256": snapshot_sha,
        }
        manifest_sha = None
        if args.manifest_out and overall_ok:
            meta = {
                "stage": args.stage,
                "created_at": utc_now(),
                "db_path": os.path.abspath(args.db),
                "data_root": os.path.abspath(args.data_root),
                "allowed_roots": list(allowed_roots),
                "evidence_path": os.path.abspath(evidence_path),
                "evidence_sha256": evidence["sha256"],
                "queue_total": len(queue_ids),
                "documents_total": len(docs),
                "selected_docs": len(entries),
                "selected_bytes": counts["bytes"],
                "selected_thumbs": counts["thumbs"],
                "selected_thumb_bytes": counts["thumb_bytes"],
                "counts": counts,
                "protected_tree_sha256": protected_tree_hash,
                "protected_sidecar_files": protected_files,
                "fk_baseline": fk_base,
                "baseline_table_counts": report["baseline_table_counts"],
                "audit_orphans": report["audit_orphans"],
                "quarantine_dir": quarantine_dir,
                "backup_dir": backup_dir,
                "queue_ids_snapshot_sha256": snapshot_sha,
            }
            manifest_sha, written_meta = write_manifest(args.manifest_out, meta, entries)
            report["manifest_sha256"] = manifest_sha
            report["manifest_entries_sha256"] = written_meta["documents_sha256"]
        report["manifest_sha256"] = manifest_sha
        return report, (0 if overall_ok else 1)
    finally:
        con.close()


def create_backup(db: str, backup_dir: str, stage: str):
    os.makedirs(backup_dir, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    dst = os.path.join(backup_dir, f"queue-image-cleanup-{stage}-{stamp}.db")
    n = 1
    while os.path.exists(dst):
        dst = os.path.join(backup_dir, f"queue-image-cleanup-{stage}-{stamp}-{n}.db")
        n += 1
    src = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        out = sqlite3.connect(dst)
        try:
            src.backup(out)
            verdict = out.execute("pragma integrity_check").fetchone()[0]
            docs = out.execute("select count(*) from documents").fetchone()[0]
        finally:
            out.close()
    finally:
        src.close()
    if verdict != "ok":
        raise CleanupError("backup integrity check failed")
    try:
        os.chmod(dst, 0o600)
    except OSError:
        pass
    return {"path": dst, "bytes": os.path.getsize(dst), "sha256": sha256_file(dst),
            "docs": docs, "integrity": verdict}


def _quarantine_targets(entries, quarantine_dir):
    targets = []
    for e in entries:
        ext = os.path.splitext(e["original_path"])[1]
        t_orig = os.path.join(quarantine_dir, "originals", f"{e['id']}{ext}")
        targets.append(("original", e["id"], e["original_path"], t_orig, int(e["size"]), e["current_sha256"]))
        for t in e["thumbs"]:
            t_thumb = os.path.join(quarantine_dir, "thumbs", os.path.basename(t["path"]))
            targets.append(("thumb", e["id"], t["path"], t_thumb, int(t["size"]), t["sha256"]))
    return targets


def _append_journal(fh, rec):
    fh.write(json.dumps(rec, sort_keys=True, separators=(",", ":")) + "\n")
    fh.flush()
    os.fsync(fh.fileno())


def restore_quarantined_files(quarantine_dir: str, journal_path: str):
    """Reverse every move in the journal, verifying hashes. Returns restored count."""
    if not os.path.isfile(journal_path):
        return 0
    with open(journal_path, encoding="utf-8") as fh:
        records = [json.loads(line) for line in fh if line.strip()]
    restored = 0
    for rec in reversed(records):
        src = rec.get("to")
        dst = rec.get("from")
        expected = rec.get("sha256")
        if not src or not dst or not os.path.isfile(src):
            continue
        if os.path.exists(dst):
            continue
        if expected and sha256_file(src) != expected:
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        os.rename(src, dst)
        restored += 1
    return restored


def quarantine_files(entries, quarantine_dir):
    os.makedirs(os.path.join(quarantine_dir, "originals"), mode=0o700, exist_ok=True)
    os.makedirs(os.path.join(quarantine_dir, "thumbs"), mode=0o700, exist_ok=True)
    journal_path = os.path.join(quarantine_dir, "moves.jsonl")
    if os.path.exists(journal_path):
        raise CleanupError("quarantine journal already exists; refusing to overwrite")
    targets = _quarantine_targets(entries, quarantine_dir)
    for _, _, _, dst, _, _ in targets:
        if os.path.exists(dst):
            raise CleanupError("quarantine target already exists; refusing to overwrite")
    journal_fd = os.open(journal_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    moved = 0
    try:
        with os.fdopen(journal_fd, "w", encoding="utf-8") as jf:
            for kind, did, src, dst, size, sha in targets:
                if not os.path.isfile(src):
                    raise CleanupError("selected file disappeared before move")
                os.rename(src, dst)
                moved += 1
                if os.path.getsize(dst) != size or sha256_file(dst) != sha:
                    raise CleanupError("quarantined file verification failed")
                _append_journal(
                    jf,
                    {
                        "kind": "move",
                        "type": kind,
                        "id": did,
                        "from": src,
                        "to": dst,
                        "size": size,
                        "sha256": sha,
                        "at": utc_now(),
                    },
                )
    except Exception:
        restore_quarantined_files(quarantine_dir, journal_path)
        raise
    return moved, journal_path, targets


def apply_db_deletions(con, entry_ids, expected_deps):
    """Delete dependent rows then documents in one transaction, asserting
    exact row counts at every step. Returns removed counts."""
    entry_ids = sorted(entry_ids)
    removed = {}
    con.execute("begin immediate")
    try:
        def del_all(sql_tmpl):
            total = 0
            for chunk in chunks(entry_ids):
                cur = con.execute(sql_tmpl.format(marks=marks(chunk)), chunk)
                total += max(cur.rowcount, 0)
            return total

        removed["critical_field_audit"] = del_all(
            "delete from critical_field_audit where field_id in ("
            "select f.id from fields f join extractions e on e.id = f.extraction_id "
            "where e.document_id in ({marks}))"
        )
        removed["identifier_garbage_audit"] = del_all(
            "delete from identifier_garbage_audit where field_id in ("
            "select f.id from fields f join extractions e on e.id = f.extraction_id "
            "where e.document_id in ({marks}))"
        )
        removed["broker_purge_audit"] = del_all(
            "delete from broker_purge_audit where field_id in ("
            "select f.id from fields f join extractions e on e.id = f.extraction_id "
            "where e.document_id in ({marks}))"
        )
        removed["corpus_reconciliation"] = del_all(
            "delete from corpus_reconciliation where document_id in ({marks})"
        )
        removed["identifier_bboxes"] = del_all(
            "delete from identifier_bboxes where document_id in ({marks})"
        )
        removed["jobs"] = del_all("delete from jobs where document_id in ({marks})")
        removed["fields"] = del_all(
            "delete from fields where extraction_id in "
            "(select id from extractions where document_id in ({marks}))"
        )
        removed["extractions"] = del_all("delete from extractions where document_id in ({marks})")
        removed["documents"] = del_all("delete from documents where id in ({marks})")
        expected = {
            "critical_field_audit": expected_deps["critical_field_audit"],
            "identifier_garbage_audit": expected_deps["identifier_garbage_audit"],
            "broker_purge_audit": expected_deps["broker_purge_audit"],
            "corpus_reconciliation": expected_deps["corpus_reconciliation"],
            "identifier_bboxes": expected_deps["identifier_bboxes"],
            "jobs": expected_deps["jobs"],
            "fields": expected_deps["fields"],
            "extractions": expected_deps["extractions"],
            "documents": len(entry_ids),
        }
        mismatches = [k for k in expected if removed.get(k) != expected[k]]
        if mismatches:
            raise CleanupError("deleted row counts did not match manifest")
        con.commit()
        return removed
    except Exception:
        con.rollback()
        raise


def _verify_manifest_live(args, meta, entries, manifest_sha):
    """Read-only pre-apply verification of the frozen manifest against live state."""
    db = meta.get("db_path")
    data_root = meta.get("data_root")
    if not db or not os.path.isfile(db):
        raise CleanupError("manifest database not found")
    if not data_root or not os.path.isdir(data_root):
        raise CleanupError("manifest data root not found")
    allowed_roots = tuple(meta.get("allowed_roots") or DEFAULT_ALLOWED_ROOTS)
    evidence_path = meta.get("evidence_path") or DEFAULT_EVIDENCE
    quarantine_dir = meta.get("quarantine_dir")
    if not quarantine_dir:
        raise CleanupError("manifest has no quarantine directory")
    if args.quarantine_dir and os.path.abspath(args.quarantine_dir) != os.path.abspath(quarantine_dir):
        raise CleanupError("quarantine directory does not match manifest")
    if args.expected_manifest_sha256 and manifest_sha != args.expected_manifest_sha256:
        raise CleanupError("manifest sha256 mismatch")
    evidence = load_verified(evidence_path)
    if evidence["sha256"] != meta.get("evidence_sha256"):
        raise CleanupError("evidence file changed since dry-run")
    if evidence["malformed"] or evidence["duplicate_conflicts"]:
        raise CleanupError("evidence file malformed")

    entry_ids = [e["id"] for e in entries]
    if len(entry_ids) != len(set(entry_ids)):
        raise CleanupError("duplicate document entries in manifest")

    if args.offline_maintenance:
        if not args.queue_ids:
            raise CleanupError("--offline-maintenance requires --queue-ids snapshot")
        queue_ids, queue_total = load_queue_file(args.queue_ids)
        queue_sha = sha256_file(args.queue_ids)
        expected_snapshot_sha = meta.get("queue_ids_snapshot_sha256")
        if expected_snapshot_sha and queue_sha != expected_snapshot_sha:
            raise CleanupError("offline queue snapshot hash does not match manifest")
        queue_source = "offline_snapshot"
    else:
        api_base = args.api_base or DEFAULT_API_BASE
        health = fetch_health(api_base)
        if not health["ok"]:
            raise CleanupError("service health/jobs gate is not idle")
        queue_ids, queue_total = fetch_queue_ids(api_base)
        queue_source = "api"
    if queue_total != meta.get("queue_total"):
        raise CleanupError("live queue total does not match manifest")
    if any(i not in queue_ids for i in entry_ids):
        raise CleanupError("a manifest document is no longer in the unassigned queue")

    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    con.execute("pragma query_only=on")
    try:
        if not integrity_ok(con):
            raise CleanupError("live database integrity check failed")
        fk_base = fk_violation_count(con)
        if fk_base != meta.get("fk_baseline"):
            raise CleanupError("live foreign_key_check baseline changed")
        all_ids = {r[0] for r in con.execute("select id from documents")}
        docs = load_docs(con)
        if len(docs) != meta.get("documents_total"):
            raise CleanupError("live document total does not match manifest")
        protected_ids, protected_files, protected_tree = scan_protected_sidecars(data_root, all_ids)
        if protected_tree != meta.get("protected_tree_sha256"):
            raise CleanupError("protected sidecar tree changed since dry-run")
        if set(entry_ids) & protected_ids:
            raise CleanupError("manifest intersects protected sidecar documents")
        by_id = {e["id"]: e for e in entries}
        for did in entry_ids:
            if did not in docs:
                raise CleanupError("manifest document is missing from live database")
            row = docs[did]
            e = by_id[did]
            if row["status"] != e["status"] or row["mime_type"] != e["mime"]:
                raise CleanupError("manifest status/mime no longer matches live database")
            if (row["original_path"] or "") != e.get("original_path"):
                raise CleanupError("manifest original path no longer matches live database")
            if (row["content_hash"] or "").strip().lower() != e.get("stored_hash"):
                raise CleanupError("manifest stored hash no longer matches live database")
            src = e["original_path"]
            if not os.path.isfile(src) or os.path.islink(src) or not is_under(src, allowed_roots):
                raise CleanupError("manifest original is missing or unsafe")
            if os.path.getsize(src) != int(e["size"]) or sha256_file(src) != e["current_sha256"]:
                raise CleanupError("manifest original size/hash changed")
            if e["mime"].startswith("image/") is False:
                raise CleanupError("manifest entry is not an image")
            if args.stage == "stage1" and did not in evidence["confirmed"]:
                raise CleanupError("manifest stage1 id is not evidence-confirmed")
            if args.stage in ("stage2a", "stage2b") and did in evidence["confirmed"]:
                raise CleanupError("manifest stage2 id became evidence-confirmed")

        thumbs_by_stem = scan_thumbs(data_root)
        nonempty = nonempty_latest_field_map(con) if args.stage in ("stage2a", "stage2b") else None
        valid_latest = latest_valid_extracted_image_ids(con) if args.stage in ("stage2a", "stage2b") else None
        for e in entries:
            did = e["id"]
            found = sorted(thumbs_by_stem.get(did, []))
            expected = sorted(t["path"] for t in e["thumbs"])
            if found != expected:
                raise CleanupError("manifest thumbnail set changed")
            for t in e["thumbs"]:
                tp = t["path"]
                if not os.path.isfile(tp) or os.path.islink(tp):
                    raise CleanupError("manifest thumbnail missing or unsafe")
                if os.path.getsize(tp) != int(t["size"]) or sha256_file(tp) != t["sha256"]:
                    raise CleanupError("manifest thumbnail size/hash changed")
            if args.stage == "stage2a":
                if e["status"] != "extracted" or did not in valid_latest or nonempty.get(did, 0) != 0:
                    raise CleanupError("manifest stage2a entry no longer has zero fields")
            elif args.stage == "stage2b":
                if e["status"] != "extracted" or did not in valid_latest or nonempty.get(did, 0) <= 0:
                    raise CleanupError("manifest stage2b entry no longer has positive fields")
        dep_maps = deps_maps(con, entry_ids)
        for e in entries:
            did = e["id"]
            for k in DEP_TABLES:
                if int(dep_maps.get(k, {}).get(did, 0)) != int(e.get("deps", {}).get(k, 0)):
                    raise CleanupError("manifest dependency counts changed")
            approved = 1 if did in dep_maps["approved_or_corrected_docs"] else 0
            if approved != int(e.get("deps", {}).get("approved_or_corrected", 0)):
                raise CleanupError("manifest approved/corrected state changed")
        expected_deps = _sum_deps(entries)
        zero_required = ["identifier_bboxes", "portraits"]
        if args.stage in ("stage1", "stage2a"):
            zero_required.append("corpus_reconciliation")
        for k in zero_required:
            if expected_deps.get(k, 0) != 0:
                raise CleanupError("manifest has non-zero protected dependency counts")
        if expected_deps.get("approved_or_corrected_docs", 0) != 0:
            raise CleanupError("manifest has approved or corrected fields")
        if broken_latest_count(con, entry_ids) != 0:
            raise CleanupError("manifest has broken latest pointers")
        if _aggregate_counts({e["id"] for e in entries}, docs, entries)["bytes"] != meta.get("selected_bytes"):
            raise CleanupError("manifest selected bytes mismatch")
        if table_counts(con, TARGET_TABLES + OTHER_TABLE_CANDIDATES) != meta.get("baseline_table_counts"):
            raise CleanupError("live baseline table counts do not match manifest")
        if audit_orphan_counts(con) != meta.get("audit_orphans"):
            raise CleanupError("live audit orphan counts do not match manifest")

        q_parent = nearest_existing_dir(quarantine_dir)
        q_dev = os.stat(q_parent).st_dev
        for e in entries:
            if os.stat(e["original_path"]).st_dev != q_dev:
                raise CleanupError("quarantine is not on the originals filesystem")
            for t in e["thumbs"]:
                if os.stat(t["path"]).st_dev != q_dev:
                    raise CleanupError("quarantine is not on the thumbnail filesystem")
        if not os.access(q_parent, os.W_OK):
            raise CleanupError("quarantine location is not writable")
        targets = _quarantine_targets(entries, quarantine_dir)
        for _, _, _, dst, _, _ in targets:
            if os.path.exists(dst):
                raise CleanupError("quarantine target already exists")
        backup_dir = meta.get("backup_dir") or os.path.join(data_root, "backups")
        closest = nearest_existing_dir(backup_dir)
        db_size = os.path.getsize(db)
        need = int(meta["selected_bytes"]) + int(meta["selected_thumb_bytes"]) + db_size
        if not os.access(closest, os.W_OK) or shutil.disk_usage(closest).free < need + (64 << 20):
            raise CleanupError("insufficient space or permission for backup/quarantine")
        return {
            "db": db,
            "data_root": data_root,
            "quarantine_dir": quarantine_dir,
            "backup_dir": backup_dir,
            "entry_ids": entry_ids,
            "expected_deps": expected_deps,
            "meta": meta,
            "entries": entries,
            "queue_source": queue_source,
            "offline_maintenance": bool(args.offline_maintenance),
        }
    finally:
        con.close()


def run_apply(args):
    if not args.maintenance_confirmed:
        raise CleanupError("--apply requires --maintenance-confirmed")
    if not args.manifest:
        raise CleanupError("--apply requires --manifest")
    if not args.stage:
        raise CleanupError("--apply requires --stage")
    if args.queue_ids_out:
        raise CleanupError("--queue-ids-out is only valid for dry-run")
    meta, entries, manifest_sha = load_manifest(args.manifest)
    if meta.get("stage") != args.stage:
        raise CleanupError("manifest stage does not match --stage")
    pre = _verify_manifest_live(args, meta, entries, manifest_sha)
    if len(entries) != meta.get("selected_docs"):
        raise CleanupError("manifest selected document count mismatch")
    backup_info = create_backup(pre["db"], pre["backup_dir"], args.stage)
    if backup_info["docs"] != meta.get("documents_total"):
        raise CleanupError("backup document count does not match manifest")
    moved = 0
    journal_path = None
    try:
        moved, journal_path, _ = quarantine_files(entries, pre["quarantine_dir"])
        con = sqlite3.connect(pre["db"], timeout=30)
        try:
            con.execute("pragma foreign_keys=on")
            removed = apply_db_deletions(con, pre["entry_ids"], pre["expected_deps"])
        finally:
            con.close()
    except Exception:
        if journal_path:
            try:
                restore_quarantined_files(pre["quarantine_dir"], journal_path)
            except Exception:
                pass
        raise

    # Post-apply DB/file verification.
    post_gates = {}
    con = sqlite3.connect(f"file:{pre['db']}?mode=ro", uri=True)
    con.execute("pragma query_only=on")
    try:
        add_gate(post_gates, "post_db_integrity", integrity_ok(con))
        add_gate(post_gates, "post_fk_baseline", fk_violation_count(con) == meta["fk_baseline"],
                 baseline=meta["fk_baseline"], actual=fk_violation_count(con))
        expected_counts = dict(meta["baseline_table_counts"])
        expected_counts["documents"] = expected_counts.get("documents", 0) - len(entries)
        expected_counts["extractions"] = expected_counts.get("extractions", 0) - pre["expected_deps"]["extractions"]
        expected_counts["fields"] = expected_counts.get("fields", 0) - pre["expected_deps"]["fields"]
        expected_counts["jobs"] = expected_counts.get("jobs", 0) - pre["expected_deps"]["jobs"]
        for k in ("corpus_reconciliation", "identifier_bboxes", "critical_field_audit",
                  "identifier_garbage_audit", "broker_purge_audit"):
            expected_counts[k] = expected_counts.get(k, 0) - pre["expected_deps"][k]
        actual_counts = table_counts(con, list(expected_counts.keys()))
        add_gate(post_gates, "post_table_counts", actual_counts == expected_counts,
                 expected=expected_counts, actual=actual_counts)
        add_gate(post_gates, "post_audit_orphans", audit_orphan_counts(con) == meta["audit_orphans"],
                 expected=meta["audit_orphans"], actual=audit_orphan_counts(con))
        left = 0
        for chunk in chunks(pre["entry_ids"]):
            left += con.execute(
                f"select count(*) from documents where id in ({marks(chunk)})", chunk
            ).fetchone()[0]
        add_gate(post_gates, "post_documents_removed", left == 0, remaining=left)
        # Verify quarantine files and source absence.
        q_ok = True
        q_files = 0
        for kind, did, src, dst, size, sha in _quarantine_targets(entries, pre["quarantine_dir"]):
            if os.path.exists(src) or not os.path.isfile(dst):
                q_ok = False
                continue
            if os.path.getsize(dst) != size or sha256_file(dst) != sha:
                q_ok = False
            q_files += 1
        add_gate(post_gates, "post_quarantine_files", q_ok and q_files == moved,
                 moved=moved, verified=q_files)
        post_tree_ids, post_tree_files, post_tree_hash = scan_protected_sidecars(pre["data_root"], set())
        tree_unchanged = (
            post_tree_files == meta["protected_sidecar_files"]
            and post_tree_hash == meta["protected_tree_sha256"]
        )
        add_gate(post_gates, "post_sidecar_tree_unchanged", tree_unchanged)
        add_gate(post_gates, "post_backup_exists",
                 os.path.isfile(backup_info["path"]) and backup_info["integrity"] == "ok")
    finally:
        con.close()
    overall_ok = all(g["ok"] for g in post_gates.values())
    return {
        "mode": "apply",
        "stage": args.stage,
        "overall_ok": overall_ok,
        "gates": post_gates,
        "applied": {
            "documents": len(entries),
            "originals_bytes": meta["selected_bytes"],
            "thumbs": meta["selected_thumbs"],
            "thumb_bytes": meta["selected_thumb_bytes"],
            "moved_files": moved,
            "removed_rows": removed,
            "backup": {"name": os.path.basename(backup_info["path"]), "bytes": backup_info["bytes"],
                       "sha256": backup_info["sha256"], "integrity": backup_info["integrity"]},
            "quarantine_dir": pre["quarantine_dir"],
            "expected_queue_total_after": meta["queue_total"] - len(entries),
            "expected_documents_total_after": meta["documents_total"] - len(entries),
            "queue_source": pre["queue_source"],
            "offline_maintenance": pre["offline_maintenance"],
        },
    }, (0 if overall_ok else 1)


def build_parser():
    ap = argparse.ArgumentParser(description="Stage/quarantine cleanup for Unassigned Queue images (dry-run by default).")
    ap.add_argument("--db", help="SQLite app.db path")
    ap.add_argument("--data-root", help="data dir holding thumbs/, headshots/, rear_licences/, backups/")
    ap.add_argument("--stage", choices=STAGES, help="cleanup stage")
    ap.add_argument("--evidence", help="ai_verified.jsonl path")
    ap.add_argument("--queue-ids", help="JSON array of queue ids (dry-run alternative to API; required for offline maintenance apply)")
    ap.add_argument("--queue-ids-out", help="dry-run: write restricted (0600) queue id snapshot for offline maintenance apply")
    ap.add_argument("--api-base", default=None, help=f"API base URL (default {DEFAULT_API_BASE})")
    ap.add_argument("--allowed-root", action="append", default=None,
                    help="allowed original storage root (repeatable; defaults to live roots)")
    ap.add_argument("--expected-queue-total", type=int, default=None)
    ap.add_argument("--expected-docs", type=int, default=None)
    ap.add_argument("--expected-bytes", type=int, default=None)
    ap.add_argument("--expected-fk-baseline", type=int, default=None)
    ap.add_argument("--quarantine-dir", default=None)
    ap.add_argument("--backup-dir", default=None)
    ap.add_argument("--manifest-out", default=None)
    ap.add_argument("--manifest", help="frozen manifest for --apply")
    ap.add_argument("--expected-manifest-sha256", default=None)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--maintenance-confirmed", action="store_true")
    ap.add_argument("--offline-maintenance", action="store_true",
                    help="apply with services stopped using --queue-ids snapshot instead of live API checks")
    return ap


def main(argv=None):
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        if args.apply:
            if not args.stage:
                ap.error("--stage is required with --apply")
            report, code = run_apply(args)
        else:
            if not (args.db and args.data_root and args.stage):
                ap.error("--db, --data-root and --stage are required (or use --apply --manifest PATH --stage STAGE)")
            report, code = run_dry_run(args)
    except CleanupError as exc:
        print(json.dumps({"overall_ok": False, "error": str(exc)}, sort_keys=True))
        return 2
    except (OSError, sqlite3.Error, urllib.error.URLError) as exc:
        # Never echo a path/filename that could identify a document or patient.
        print(json.dumps({"overall_ok": False, "error": type(exc).__name__}, sort_keys=True))
        return 2
    print(json.dumps(report, indent=2, sort_keys=True))
    return code


if __name__ == "__main__":
    sys.exit(main())
