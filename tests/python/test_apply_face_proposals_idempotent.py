"""apply_face_proposals.py must be idempotent: re-running --apply must not
re-apply the same proposals or append duplicate lines to face_applied.jsonl
(measured incident: 21 ledger lines for 19 unique relPaths).
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "apply_face_proposals.py"


def _jsonl(rows) -> str:
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def make_root(tmp_path: Path) -> Path:
    root = tmp_path / "headshots"
    root.mkdir(parents=True)
    (root / "face_proposals.jsonl").write_text(
        _jsonl([
            {"relPath": "s/a.jpg", "docId": "d1", "suggestedIdentityId": "id-1",
             "similarity": 0.9, "margin": 0.2, "tier": "strong"},
            {"relPath": "s/b.jpg", "docId": "d1", "suggestedIdentityId": "id-1",
             "similarity": 0.8, "margin": 0.15, "tier": "strong"},
        ]),
        encoding="utf-8",
    )
    (root / "index.jsonl").write_text(
        _jsonl([{
            "docId": "d1", "subdir": "s", "doc": "d1.pdf", "page": 0, "source": "d1.pdf",
            "headshots": [
                {"crop": "a.jpg", "relPath": "s/a.jpg", "bbox": [0, 0, 1, 1], "verified": True},
                {"crop": "b.jpg", "relPath": "s/b.jpg", "bbox": [0, 0, 1, 1], "verified": True},
            ],
        }]),
        encoding="utf-8",
    )
    (root / "face_index.jsonl").write_text(
        _jsonl([
            {"relPath": "s/a.jpg", "docId": "d1", "identityId": ""},
            {"relPath": "s/b.jpg", "docId": "d1", "identityId": ""},
        ]),
        encoding="utf-8",
    )
    return root


def run(root: Path, *extra: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--headshots-root", str(root), "--apply", *extra],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )


def read_ledger(root: Path) -> list:
    ledger = root / "face_applied.jsonl"
    if not ledger.exists():
        return []
    return [json.loads(l) for l in ledger.read_text(encoding="utf-8").splitlines() if l.strip()]


def test_second_apply_is_a_noop(tmp_path: Path):
    root = make_root(tmp_path)

    first = run(root)
    assert first.returncode == 0, first.stderr
    ledger = read_ledger(root)
    assert len(ledger) == 2, f"first run should apply 2 proposals, got {len(ledger)}"

    # The ledger and index blobs after the first apply are the reference state.
    ledger_after_first = (root / "face_applied.jsonl").read_text(encoding="utf-8")
    face_after_first = (root / "face_index.jsonl").read_text(encoding="utf-8")
    index_after_first = (root / "index.jsonl").read_text(encoding="utf-8")

    second = run(root)
    assert second.returncode == 0, second.stderr
    assert "skip (already applied): 2" in second.stdout, second.stdout

    assert (root / "face_applied.jsonl").read_text(encoding="utf-8") == ledger_after_first, \
        "re-running --apply must not append duplicate ledger lines"
    assert (root / "face_index.jsonl").read_text(encoding="utf-8") == face_after_first
    assert (root / "index.jsonl").read_text(encoding="utf-8") == index_after_first


def test_force_bypasses_the_guard(tmp_path: Path):
    root = make_root(tmp_path)
    assert run(root).returncode == 0
    forced = run(root, "--force")
    assert forced.returncode == 0, forced.stderr
    # --force re-applies proposals whose parent rows are still unassigned; the
    # first apply already assigned the parent row, so the force run finds
    # nothing new (parent-level "already assigned" still holds) -- but it must
    # not error out, and the dry-run-equivalent guard must be visible as off.
    assert "skip (already applied)" not in forced.stdout, forced.stdout
