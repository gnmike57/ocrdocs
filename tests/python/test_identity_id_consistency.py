"""identity_id_consistency.py: verifies stored headshot-layer identityIds
against the app DB's own recompute, and the apply ledger's uniqueness.
"""
from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))

import identity_id_consistency as checker  # noqa: E402
from build_headshots_index import app_identity_id  # noqa: E402


def _jsonl(rows) -> str:
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def make_db(tmp_path: Path) -> Path:
    db = tmp_path / "app.db"
    con = sqlite3.connect(db)
    con.executescript(
        """
        CREATE TABLE documents (id TEXT PRIMARY KEY, original_path TEXT);
        CREATE TABLE extractions (id TEXT PRIMARY KEY, document_id TEXT, created_at TEXT);
        CREATE TABLE fields (extraction_id TEXT, field_name TEXT, field_value TEXT, corrected_value TEXT);
        """
    )
    con.execute("INSERT INTO documents VALUES ('doc-1', 'x/d1.pdf')")
    con.execute("INSERT INTO extractions VALUES ('ext-1', 'doc-1', '2026-01-01')")
    con.executemany(
        "INSERT INTO fields VALUES ('ext-1', ?, ?, NULL)",
        [
            ("Family Name / Surname", "Smith"),
            ("Given Names / First Name", "Jane"),
            ("Date of Birth (DOB)", "14/08/1988"),
        ],
    )
    con.commit()
    con.close()
    return db


IDENTITY = app_identity_id("Smith", "Jane", "14/08/1988")


def make_root(tmp_path: Path, *, identity_id: str = IDENTITY, duplicated_ledger: bool = False) -> Path:
    root = tmp_path / "headshots"
    root.mkdir(parents=True, exist_ok=True)
    (root / "index.jsonl").write_text(
        _jsonl([{
            "docId": "doc-1", "identityId": identity_id, "subdir": "s", "doc": "d1.pdf",
            "page": 0, "source": "d1.pdf",
            "headshots": [{"crop": "a.jpg", "relPath": "s/a.jpg", "bbox": [0, 0, 1, 1], "verified": True}],
        }]),
        encoding="utf-8",
    )
    (root / "face_index.jsonl").write_text(
        _jsonl([{"relPath": "s/a.jpg", "docId": "doc-1", "identityId": identity_id}]),
        encoding="utf-8",
    )
    ledger_rows = [{"relPath": "s/a.jpg", "docId": "doc-1", "suggestedIdentityId": identity_id}]
    if duplicated_ledger:
        ledger_rows.append(dict(ledger_rows[0]))
    (root / "face_applied.jsonl").write_text(_jsonl(ledger_rows), encoding="utf-8")
    (root / "face_proposals.jsonl").write_text(
        _jsonl([{"relPath": "s/b.jpg", "docId": "doc-1", "suggestedIdentityId": identity_id,
                 "similarity": 0.9, "margin": 0.2, "tier": "strong"}]),
        encoding="utf-8",
    )
    return root


def run_checker(db: Path, root: Path) -> int:
    return checker.main(["--db", str(db), "--headshots", str(root)])


def test_consistent_state_passes(tmp_path: Path, capsys):
    db = make_db(tmp_path)
    root = make_root(tmp_path)
    assert run_checker(db, root) == 0
    out = capsys.readouterr().out
    assert "CONSISTENT" in out


def test_stale_index_identity_is_flagged(tmp_path: Path, capsys):
    db = make_db(tmp_path)
    root = make_root(tmp_path, identity_id="0" * 16)
    assert run_checker(db, root) == 1
    out = capsys.readouterr().out
    assert "index.jsonl docId=doc-1" in out
    assert "INCONSISTENT" in out


def test_duplicate_apply_ledger_lines_are_flagged(tmp_path: Path, capsys):
    db = make_db(tmp_path)
    root = make_root(tmp_path, duplicated_ledger=True)
    assert run_checker(db, root) == 1
    out = capsys.readouterr().out
    assert "face_applied relPath=s/a.jpg applied 2 times" in out


def test_dangling_proposal_identity_is_flagged(tmp_path: Path):
    db = make_db(tmp_path)
    root = make_root(tmp_path, identity_id="")  # unassigned in index/face files
    return_code = run_checker(db, root)
    # Proposals reference the real computed identity, which IS the app set -- ok;
    # but index/face rows carrying no identityId with a doc that DOES have one
    # is a mismatch.
    assert return_code == 1
