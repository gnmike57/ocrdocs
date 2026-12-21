"""Tests for scripts/apply_evidence_adjudication.py (safe backup + apply)."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "apply_evidence_adjudication.py"


def _jsonl(rows):
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def make_root(tmp_path: Path) -> Path:
    root = tmp_path / "data"
    hs = root / "headshots"
    (hs / "sub").mkdir(parents=True)
    (hs / "sub" / "face.jpg").write_bytes(b"face-bytes")
    (hs / "sub" / "junk.jpg").write_bytes(b"junk-bytes")
    (hs / "sub" / "other.jpg").write_bytes(b"other-bytes")
    (hs / "sub" / "assigned.jpg").write_bytes(b"assigned-bytes")
    (hs / "sub" / "review.jpg").write_bytes(b"review-bytes")
    (hs / "sub" / "junk-unverified.jpg").write_bytes(b"junk-review-bytes")
    (hs / "index.jsonl").write_text(
        _jsonl([
            {
                "docId": "d1", "identityId": None, "subdir": "sub", "doc": "d1.pdf", "page": 1,
                "headshots": [
                    {"crop": "face.jpg", "relPath": "sub/face.jpg", "bbox": [0, 0, 10, 10], "verified": True},
                    {"crop": "junk.jpg", "relPath": "sub/junk.jpg", "bbox": [0, 0, 10, 10], "verified": True},
                    {"crop": "other.jpg", "relPath": "sub/other.jpg", "bbox": [0, 0, 10, 10], "verified": True},
                ],
            },
            {
                "docId": "d2", "identityId": "existing-profile", "subdir": "sub", "doc": "d2.pdf", "page": 1,
                "headshots": [
                    {"crop": "assigned.jpg", "relPath": "sub/assigned.jpg", "bbox": [0, 0, 10, 10], "verified": True},
                    {"crop": "review.jpg", "relPath": "sub/review.jpg", "bbox": [0, 0, 10, 10], "verified": False},
                    {"crop": "junk-unverified.jpg", "relPath": "sub/junk-unverified.jpg", "bbox": [0, 0, 10, 10], "verified": False},
                ],
            },
        ]),
        encoding="utf-8",
    )
    (hs / "face_index.jsonl").write_text(
        _jsonl([
            {"relPath": "sub/face.jpg", "identityId": ""},
            {"relPath": "sub/junk.jpg", "identityId": ""},
        ]),
        encoding="utf-8",
    )
    (hs / "face_proposals.jsonl").write_text(
        _jsonl([{"relPath": "sub/junk.jpg", "tier": "ambiguous"}]),
        encoding="utf-8",
    )
    rl = root / "rear_licences"
    (rl / "assets" / "cards").mkdir(parents=True)
    (rl / "assets" / "cards" / "card1.png").write_bytes(b"card1")
    (rl / "assets" / "cards" / "shared.png").write_bytes(b"shared")
    (rl / "assets" / "cards" / "page1.png").write_bytes(b"page1")
    (rl / "index.jsonl").write_text(
        _jsonl([
            {"occurrenceKey": "occ-1", "identityId": None, "assignmentState": "unassigned",
             "cardAsset": "assets/cards/card1.png", "pageAsset": "assets/cards/page1.png"},
            {"occurrenceKey": "occ-2", "identityId": None, "assignmentState": "unassigned",
             "cardAsset": "assets/cards/shared.png", "pageAsset": "assets/cards/page1.png"},
            {"occurrenceKey": "occ-3", "identityId": None, "assignmentState": "unassigned",
             "cardAsset": "assets/cards/shared.png", "pageAsset": "assets/cards/page1.png"},
        ]),
        encoding="utf-8",
    )
    return root


def run_apply(root: Path, plan: dict):
    plan_path = root / "plan.json"
    plan_path.write_text(json.dumps(plan), encoding="utf-8")
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--data-root", str(root), "--plan", str(plan_path), "--apply"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )


def test_dry_run_changes_nothing(tmp_path: Path):
    root = make_root(tmp_path)
    before = (root / "headshots" / "index.jsonl").read_text(encoding="utf-8")
    plan = {"headshots": [{"relPath": "sub/junk.jpg", "action": "delete"}], "rears": []}
    plan_path = root / "plan.json"
    plan_path.write_text(json.dumps(plan), encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--data-root", str(root), "--plan", str(plan_path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    assert proc.returncode == 0, proc.stderr
    assert (root / "headshots" / "index.jsonl").read_text(encoding="utf-8") == before
    assert (root / "headshots" / "sub" / "junk.jpg").is_file()
    assert '"dryRun": true' in proc.stdout


def test_apply_assign_delete_backup_and_shared_assets(tmp_path: Path):
    root = make_root(tmp_path)
    plan = {
        "headshots": [
            {"relPath": "sub/face.jpg", "action": "assign", "identityId": "profile-1"},
            {"relPath": "sub/junk.jpg", "action": "delete", "reason": "non_face"},
            {"relPath": "sub/assigned.jpg", "action": "delete", "reason": "should skip"},
        ],
        "rears": [
            {"occurrenceKey": "occ-1", "action": "assign", "identityId": "profile-1"},
            {"occurrenceKey": "occ-2", "action": "delete", "reason": "not_licence"},
        ],
    }
    proc = run_apply(root, plan)
    assert proc.returncode == 0, proc.stderr
    summary = json.loads(proc.stdout)
    assert summary["headshots"]["assign"] == 1 and summary["headshots"]["delete"] == 1
    assert summary["headshots"]["skipped"] == 1, "already-assigned row must never be overwritten"
    assert summary["rears"]["assign"] == 1 and summary["rears"]["delete"] == 1

    hs_rows = [json.loads(l) for l in (root / "headshots" / "index.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    row = hs_rows[0]
    faces = {f["crop"]: f for f in row["headshots"]}
    assert faces["face.jpg"]["identityId"] == "profile-1"
    assert "junk.jpg" not in faces
    assert "other.jpg" in faces
    assert row.get("identityId") is None
    assert not (root / "headshots" / "sub" / "junk.jpg").exists()
    assert (root / "headshots" / "sub" / "assigned.jpg").exists()
    face_rows = [json.loads(l) for l in (root / "headshots" / "face_index.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    assert all(r["relPath"] != "sub/junk.jpg" for r in face_rows)
    assert next(r for r in face_rows if r["relPath"] == "sub/face.jpg")["identityId"] == "profile-1"

    rear_rows = [json.loads(l) for l in (root / "rear_licences" / "index.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    by_key = {r["occurrenceKey"]: r for r in rear_rows}
    assert by_key["occ-1"]["identityId"] == "profile-1" and by_key["occ-1"]["assignmentState"] == "assigned"
    assert "occ-2" not in by_key and "occ-3" in by_key
    # card1/page1 only referenced by occ-1 (kept), shared still referenced by occ-3 (kept).
    assert (root / "rear_licences" / "assets" / "cards" / "shared.png").is_file()
    assert (root / "rear_licences" / "assets" / "cards" / "card1.png").is_file()
    backup = Path(summary["backupRoot"])
    assert (backup / "headshots_index.jsonl").is_file()
    assert (backup / "headshots_deleted" / "sub__junk.jpg" / "junk.jpg").is_file() or any((backup / "headshots_deleted").rglob("junk.jpg"))
    assert (root / "evidence_adjudication_log.jsonl").is_file()


def test_verify_marks_unverified_attached_face_and_protects_verified(tmp_path: Path):
    root = make_root(tmp_path)
    plan = {
        "headshots": [
            {"relPath": "sub/review.jpg", "action": "verify"},
            {"relPath": "sub/review.jpg", "action": "assign", "identityId": "nope"},
            {"relPath": "sub/review.jpg", "action": "delete"},
            {"relPath": "sub/junk-unverified.jpg", "action": "delete"},
        ],
        "rears": [],
    }
    proc = run_apply(root, plan)
    assert proc.returncode == 0, proc.stderr
    summary = json.loads(proc.stdout)
    assert summary["headshots"]["verify"] == 1
    assert summary["headshots"]["delete"] == 1, "unverified needs_review junk can be deleted"
    rows = [json.loads(l) for l in (root / "headshots" / "index.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    faces = {f["crop"]: f for r in rows for f in r["headshots"]}
    assert faces["assigned.jpg"]["verified"] is True
    assert faces["review.jpg"]["verified"] is True
    assert "junk-unverified.jpg" not in faces
    assert not (root / "headshots" / "sub" / "junk-unverified.jpg").exists()
    # The operation order was verify -> assign(skipped) -> delete(now verified, skipped),
    # so the verified crop file must remain.
    assert (root / "headshots" / "sub" / "review.jpg").is_file()
    assert summary["headshots"]["skipped"] >= 2


def test_deleting_last_occurrence_removes_unreferenced_assets(tmp_path: Path):
    root = make_root(tmp_path)
    plan = {
        "headshots": [],
        "rears": [
            {"occurrenceKey": "occ-1", "action": "delete"},
            {"occurrenceKey": "occ-2", "action": "delete"},
            {"occurrenceKey": "occ-3", "action": "delete"},
        ],
    }
    proc = run_apply(root, plan)
    assert proc.returncode == 0, proc.stderr
    summary = json.loads(proc.stdout)
    assert summary["rears"]["assets_deleted"] == 3
    rl = root / "rear_licences"
    assert not (rl / "assets" / "cards" / "card1.png").exists()
    assert not (rl / "assets" / "cards" / "shared.png").exists()
    assert not (rl / "assets" / "cards" / "page1.png").exists()
    assert (rl / "index.jsonl").read_text(encoding="utf-8").strip() == ""
