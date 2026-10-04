"""delete_identity_documents.py must remove a person's documents and everything
derived from them, and must NOT unlink a rear-licence asset that a surviving
occurrence still references (assets are content-hash named and shared).

Measured against the real corpus this ran on: 2 documents, 2 jobs, 2 extractions,
2 reconciliation rows, 111 fields, 6 files, 1 sidecar line each.
"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "delete_identity_documents.py"

DOC_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"  # unique assets
DOC_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"  # shares its page asset
SHARED_PAGE = "assets/pages/shared.jpg"
ONLY_CARD = "assets/cards/only-card.jpg"
ONLY_PAGE = "assets/pages/only-page.jpg"


def _jsonl(rows) -> str:
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def build_corpus(tmp_path: Path):
    """A miniature corpus: two doomed documents, one surviving one, shared assets."""
    db = tmp_path / "app.db"
    con = sqlite3.connect(db)
    con.executescript(
        """
        create table documents (id text primary key, filename text, original_path text, status text);
        create table extractions (id text primary key, document_id text, extraction_version integer);
        create table fields (id text primary key, extraction_id text, field_name text, field_value text);
        create table jobs (id text primary key, document_id text, status text);
        create table corpus_reconciliation (source_hash text, document_id text, source_path text);
        """
    )
    originals = {}
    for doc, name in ((DOC_A, "a.pdf"), (DOC_B, "b.jpg")):
        originals[doc] = tmp_path / name
        originals[doc].write_bytes(b"original bytes for " + name.encode())
        con.execute("insert into documents values (?,?,?,?)", (doc, name, str(originals[doc]), "extracted"))
        con.execute("insert into extractions values (?,?,?)", ("ext-" + doc, doc, 1))
        con.execute("insert into fields values (?,?,?,?)", ("f1-" + doc, "ext-" + doc, "family_name", "BROWNE"))
        con.execute("insert into fields values (?,?,?,?)", ("f2-" + doc, "ext-" + doc, "given_names", "SCOTT"))
        con.execute("insert into jobs values (?,?,?)", ("job-" + doc, doc, "completed"))
        con.execute("insert into corpus_reconciliation values (?,?,?)", ("hash-" + doc, doc, name))
    con.execute("insert into documents values (?,?,?,?)", ("survivor", "s.pdf", str(tmp_path / "s.pdf"), "extracted"))
    con.commit()
    con.close()

    data_root = tmp_path / "data"
    (data_root / "thumbs").mkdir(parents=True)
    (data_root / "backups").mkdir(parents=True)
    (data_root / "rear_licences" / "assets" / "cards").mkdir(parents=True)
    (data_root / "rear_licences" / "assets" / "pages").mkdir(parents=True)
    for doc in (DOC_A, DOC_B):
        (data_root / "thumbs" / f"{doc}.webp").write_bytes(b"thumb")
    rl = data_root / "rear_licences"
    for rel in (ONLY_CARD, ONLY_PAGE, SHARED_PAGE):
        (rl / rel).write_bytes(b"asset")
    rows = [
        {"occurrenceKey": "occ-a", "documentId": DOC_A, "cardAsset": ONLY_CARD, "pageAsset": ONLY_PAGE},
        {"occurrenceKey": "occ-b", "documentId": DOC_B, "cardAsset": ONLY_CARD, "pageAsset": SHARED_PAGE},
        {"occurrenceKey": "occ-survivor", "documentId": "survivor", "cardAsset": ONLY_CARD, "pageAsset": SHARED_PAGE},
    ]
    (rl / "index.jsonl").write_text(_jsonl(rows), encoding="utf-8")
    (rl / "provenance.jsonl").write_text(_jsonl(rows), encoding="utf-8")
    return db, data_root, originals


def run_script(db: Path, data_root: Path, docs, apply: bool = False):
    cmd = [sys.executable, str(SCRIPT), "--db", str(db), "--data-root", str(data_root)]
    for doc in docs:
        cmd += ["--document-id", doc]
    if apply:
        cmd += ["--apply"]
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def test_dry_run_writes_nothing(tmp_path):
    db, data_root, originals = build_corpus(tmp_path)
    before = db.stat().st_mtime_ns
    res = run_script(db, data_root, [DOC_A, DOC_B])
    assert res.returncode == 0, res.stderr
    assert "DRY RUN" in res.stdout
    assert "fields=4" in res.stdout and "documents=2" in res.stdout
    assert db.stat().st_mtime_ns == before
    assert not list((data_root / "backups").glob("*.db"))
    assert originals[DOC_A].exists() and (data_root / "thumbs" / f"{DOC_A}.webp").exists()


def test_apply_deletes_rows_files_and_sidecar_lines_but_keeps_shared_assets(tmp_path):
    db, data_root, originals = build_corpus(tmp_path)
    res = run_script(db, data_root, [DOC_A, DOC_B], apply=True)
    assert res.returncode == 0, res.stderr
    assert "integrity=ok" in res.stdout

    con = sqlite3.connect(db)
    try:
        for table, column in (
            ("documents", "id"),
            ("extractions", "document_id"),
            ("jobs", "document_id"),
            ("corpus_reconciliation", "document_id"),
        ):
            left = con.execute(
                f"select count(*) from {table} where {column} in (?,?)", (DOC_A, DOC_B)
            ).fetchone()[0]
            assert left == 0, f"{table} still holds rows for the deleted documents"
        assert con.execute("select count(*) from fields where extraction_id in (?,?)", ("ext-" + DOC_A, "ext-" + DOC_B)).fetchone()[0] == 0
        assert con.execute("select count(*) from documents where id='survivor'").fetchone()[0] == 1
    finally:
        con.close()

    # every file that belonged only to them is gone
    assert not originals[DOC_A].exists() and not originals[DOC_B].exists()
    assert not (data_root / "thumbs" / f"{DOC_A}.webp").exists()
    assert not (data_root / "thumbs" / f"{DOC_B}.webp").exists()
    rl = data_root / "rear_licences"
    assert not (rl / ONLY_PAGE).exists(), "an asset referenced by nobody must be unlinked"
    # shared assets survive: the survivor still references both of these
    assert (rl / SHARED_PAGE).exists(), "a shared page asset must be kept"
    assert (rl / ONLY_CARD).exists(), "an asset still referenced by the survivor must be kept"

    # sidecars keep only the surviving occurrence
    for name in ("index.jsonl", "provenance.jsonl"):
        kept = [json.loads(ln) for ln in (rl / name).read_text(encoding="utf-8").splitlines() if ln.strip()]
        assert [r["documentId"] for r in kept] == ["survivor"]

    # a verified backup was taken, and it still holds what was deleted
    backups = list((data_root / "backups").glob("delete-identity-*.db"))
    assert len(backups) == 1
    bcon = sqlite3.connect(backups[0])
    try:
        assert bcon.execute("pragma integrity_check").fetchone()[0] == "ok"
        assert bcon.execute("select count(*) from documents where id in (?,?)", (DOC_A, DOC_B)).fetchone()[0] == 2
    finally:
        bcon.close()


def test_missing_document_id_is_refused_before_anything_is_written(tmp_path):
    db, data_root, _ = build_corpus(tmp_path)
    res = run_script(db, data_root, [DOC_A, "not-a-real-document"], apply=True)
    assert res.returncode != 0
    assert "missing document ids" in res.stderr
    con = sqlite3.connect(db)
    try:
        assert con.execute("select count(*) from documents where id=?", (DOC_A,)).fetchone()[0] == 1
    finally:
        con.close()
    assert not list((data_root / "backups").glob("*.db"))

