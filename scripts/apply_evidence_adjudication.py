#!/usr/bin/env python3
"""Apply an evidence adjudication plan to the headshot and rear-licence indexes.

The plan is a JSON document produced after per-image review (e.g. DeepSeek
vision classification + deterministic profile matching). This script is
deliberately dry-run by default and makes a timestamped backup of every index
it touches plus every deleted crop/asset before writing anything.

Plan shape::

    {
      "headshots": [
        {"relPath": "subdir/crop.jpg", "action": "assign", "identityId": "abc..."},
        {"relPath": "subdir/junk.jpg", "action": "delete", "reason": "non_face"}
      ],
      "rears": [
        {"occurrenceKey": "...", "action": "assign", "identityId": "abc..."},
        {"occurrenceKey": "...", "action": "delete", "reason": "not_licence"}
      ]
    }

Only headshots that are currently unassigned (record-level identityId empty)
may be changed; already-assigned rows are skipped, never overwritten. Rear rows
are assigned by setting their stored identityId (which placeRearLicences reads
as `stored_identity`). Deleted crop files are archived outside the served roots
before removal; rear assets are unlinked only when no remaining occurrence
references them.

The audit log contains only file/occurrence keys and profile ids -- never
names, DOB values, document numbers or OCR text.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, List

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _atomic_write_lines(path: Path, records: List[Dict[str, Any]]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def _load_jsonl(path: Path) -> List[Dict[str, Any]]:
    if not path.is_file():
        return []
    rows: List[Dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _safe_rel(root: Path, rel: str) -> Path:
    rel_norm = str(rel or "").replace("\\", "/").lstrip("/")
    target = (root / rel_norm).resolve()
    if root.resolve() not in target.parents and target != root.resolve():
        raise ValueError("path escapes asset root")
    return target


def _archive_file(path: Path, archive_root: Path, label: str) -> str | None:
    if not path.is_file():
        return None
    dest = archive_root / label / path.name
    n = 1
    while dest.exists():
        dest = archive_root / label / f"{path.stem}~{n}{path.suffix}"
        n += 1
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, dest)
    return str(dest)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data-root", default=os.environ.get("OCRDOCS_DATA_ROOT", "/home/flak3dd/ocrdocs/data"))
    ap.add_argument("--plan", required=True, help="adjudication plan JSON")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--backup-root", default=None)
    args = ap.parse_args()

    data_root = Path(os.path.abspath(args.data_root))
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    headshot_decisions = plan.get("headshots") or []
    rear_decisions = plan.get("rears") or []

    hs_root = data_root / "headshots"
    hs_index = hs_root / "index.jsonl"
    face_index = hs_root / "face_index.jsonl"
    rear_root = data_root / "rear_licences"
    rear_index = rear_root / "index.jsonl"

    stamp = _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_root = Path(args.backup_root) if args.backup_root else data_root / "backups" / f"evidence-adjudication-{stamp}"
    audit_rows: List[Dict[str, Any]] = []
    changed = False

    # ---- headshots ---------------------------------------------------------
    hs_rows = _load_jsonl(hs_index)
    rel_to_entries: Dict[str, List[tuple[Dict[str, Any], Dict[str, Any], str]]] = {}
    for rec in hs_rows:
        subdir = str(rec.get("subdir") or "_unassigned")
        for face in rec.get("headshots") or []:
            if not isinstance(face, dict):
                continue
            crop = str(face.get("crop") or "")
            rel = str(face.get("relPath") or f"{subdir}/{crop}").replace("\\", "/")
            # The index can contain duplicate records referencing the same crop
            # path (measured: one unverified crop appeared in two rows for the
            # same document). Every occurrence of the relPath must be updated,
            # not just the last row in the map.
            rel_to_entries.setdefault(rel, []).append((rec, face, rel))

    def style_rel(rec: Dict[str, Any], face: Dict[str, Any]) -> str:
        subdir = str(rec.get("subdir") or "_unassigned")
        return str(face.get("relPath") or f"{subdir}/{face.get('crop')}").replace("\\", "/")

    deleted_rels: set[str] = set()
    hs_row_dirty: set[int] = set()
    for decision in headshot_decisions:
        rel = str(decision.get("relPath") or "").replace("\\", "/")
        action = str(decision.get("action") or "")
        entries = rel_to_entries.get(rel)
        if not entries:
            audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": "missing"})
            continue
        def entry_ids(entry):
            rec, face, _ = entry
            return str(rec.get("identityId") or "").strip() or str(face.get("identityId") or "").strip()
        if action == "verify":
            eligible = [(rec, face, eid) for rec, face, _ in entries if (eid := entry_ids((rec, face, _))) and not bool(face.get("verified"))]
            if not eligible:
                any_identity = any(entry_ids(e) for e in entries)
                result = "skipped_already_verified" if any_identity else "missing_identity"
                audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": result})
                continue
            for rec, face, _eid in eligible:
                face["verified"] = True
                hs_row_dirty.add(id(rec))
            changed = True
            audit_rows.append({"kind": "headshot", "relPath": rel, "action": "verify", "identityId": eligible[0][2], "result": "planned" if not args.apply else "applied"})
            continue
        if action == "assign":
            if any(entry_ids(e) for e in entries):
                audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": "skipped_already_assigned"})
                continue
            identity_id = str(decision.get("identityId") or "").strip()
            if not identity_id:
                audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": "missing_identityId"})
                continue
            for rec, face, _ in entries:
                face["identityId"] = identity_id
                # A DeepSeek face match is a verified human portrait (some old
                # unassigned crops carried verified=false from the faded fusion
                # pass); mark it verified so it lands on the profile gallery as
                # an assigned photo rather than staying in the review queue.
                face["verified"] = True
                hs_row_dirty.add(id(rec))
            changed = True
            audit_rows.append({"kind": "headshot", "relPath": rel, "action": "assign", "identityId": identity_id, "result": "planned" if not args.apply else "applied"})
            continue
        if action == "delete":
            protected = any(entry_ids(e) and bool(e[1].get("verified")) for e in entries)
            if protected:
                audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": "skipped_already_assigned"})
                continue
            crop_file = _safe_rel(hs_root, rel)
            if crop_file.is_file():
                if args.apply:
                    archive_label = rel.replace("/", "__")
                    _archive_file(crop_file, backup_root / "headshots_deleted", archive_label)
                    try:
                        crop_file.unlink()
                    except OSError as exc:
                        audit_rows.append({"kind": "headshot", "relPath": rel, "action": "delete", "result": f"unlink_failed:{type(exc).__name__}"})
                        continue
            # If the file is already absent (e.g. a duplicate row earlier in
            # the same plan deleted the shared file), still clean the index row.
            deleted_rels.add(rel)
            for rec, _face, _ in entries:
                rec_faces = rec.get("headshots") or []
                rec["headshots"] = [f for f in rec_faces if style_rel(rec, f) != rel]
                hs_row_dirty.add(id(rec))
            changed = True
            audit_rows.append({"kind": "headshot", "relPath": rel, "action": "delete", "result": "planned" if not args.apply else "applied"})
            continue
        audit_rows.append({"kind": "headshot", "relPath": rel, "action": action, "result": "ignored_action"})

    new_hs_rows = []
    for rec in hs_rows:
        if id(rec) in hs_row_dirty and not (rec.get("headshots") or []):
            continue  # every crop deleted -> drop the empty row
        new_hs_rows.append(rec)

    # ---- rears -------------------------------------------------------------
    rear_rows = _load_jsonl(rear_index)
    rear_by_key = {str(r.get("occurrenceKey") or ""): r for r in rear_rows}
    removed_keys: set[str] = set()
    rear_dirty = False
    for decision in rear_decisions:
        key = str(decision.get("occurrenceKey") or "")
        action = str(decision.get("action") or "")
        row = rear_by_key.get(key)
        if not row:
            audit_rows.append({"kind": "rear_licence", "occurrenceKey": key, "action": action, "result": "missing"})
            continue
        if action == "assign":
            identity_id = str(decision.get("identityId") or "").strip()
            if not identity_id:
                audit_rows.append({"kind": "rear_licence", "occurrenceKey": key, "action": action, "result": "missing_identityId"})
                continue
            row["identityId"] = identity_id
            row["assignmentState"] = "assigned"
            rear_dirty = True
            changed = True
            audit_rows.append({"kind": "rear_licence", "occurrenceKey": key, "action": "assign", "identityId": identity_id, "result": "planned" if not args.apply else "applied"})
        elif action == "delete":
            removed_keys.add(key)
            rear_dirty = True
            changed = True
            audit_rows.append({"kind": "rear_licence", "occurrenceKey": key, "action": "delete", "result": "planned" if not args.apply else "applied"})
        else:
            audit_rows.append({"kind": "rear_licence", "occurrenceKey": key, "action": action, "result": "ignored_action"})

    new_rear_rows = [r for r in rear_rows if str(r.get("occurrenceKey") or "") not in removed_keys]
    # Assets that are no longer referenced by any remaining occurrence are
    # archived + removed on apply. Shared assets stay.
    remaining_assets = set()
    for r in new_rear_rows:
        for field in ("cardAsset", "pageAsset"):
            val = str(r.get(field) or "").replace("\\", "/").lstrip("./")
            if val:
                remaining_assets.add(val)
    deleted_assets: List[str] = []
    for key in removed_keys:
        row = rear_by_key.get(key)
        if not row:
            continue
        for field in ("cardAsset", "pageAsset"):
            val = str(row.get(field) or "").replace("\\", "/").lstrip("./")
            if not val or val in remaining_assets:
                continue
            # assets paths are relative to rear_licences/ (e.g. assets/cards/x.png)
            candidate = _safe_rel(rear_root, val)
            if candidate.is_file():
                if args.apply:
                    label = val.replace("/", "__")
                    _archive_file(candidate, backup_root / "rear_assets_deleted", label)
                    try:
                        candidate.unlink()
                    except OSError:
                        continue
                deleted_assets.append(val)

    summary = {
        "at": _now(),
        "applied": bool(args.apply),
        "backupRoot": str(backup_root),
        "headshots": {
            "decisions": len(headshot_decisions),
            "assign": sum(1 for a in audit_rows if a["kind"] == "headshot" and a["action"] == "assign" and a["result"] in ("planned", "applied")),
            "verify": sum(1 for a in audit_rows if a["kind"] == "headshot" and a["action"] == "verify" and a["result"] in ("planned", "applied")),
            "delete": sum(1 for a in audit_rows if a["kind"] == "headshot" and a["action"] == "delete" and a["result"] in ("planned", "applied")),
            "skipped": sum(1 for a in audit_rows if a["kind"] == "headshot" and str(a["result"]).startswith(("skipped", "missing", "unlink"))),
            "rows_before": len(hs_rows),
            "rows_after": len(new_hs_rows),
        },
        "rears": {
            "decisions": len(rear_decisions),
            "assign": sum(1 for a in audit_rows if a["kind"] == "rear_licence" and a["action"] == "assign" and a["result"] in ("planned", "applied")),
            "delete": sum(1 for a in audit_rows if a["kind"] == "rear_licence" and a["action"] == "delete" and a["result"] in ("planned", "applied")),
            "rows_before": len(rear_rows),
            "rows_after": len(new_rear_rows),
            "assets_deleted": len(deleted_assets),
        },
    }

    if not args.apply:
        summary["dryRun"] = True
        print(json.dumps(summary, indent=1, sort_keys=True))
        return 0

    if not changed:
        summary["noop"] = True
        print(json.dumps(summary, indent=1, sort_keys=True))
        return 0

    backup_root.mkdir(parents=True, exist_ok=True)
    for src, name in ((hs_index, "headshots_index.jsonl"), (face_index, "headshots_face_index.jsonl"), (rear_index, "rear_licences_index.jsonl")):
        if src.is_file():
            shutil.copy2(src, backup_root / name)

    if hs_row_dirty:
        _atomic_write_lines(hs_index, new_hs_rows)
    if rear_dirty:
        _atomic_write_lines(rear_index, new_rear_rows)

    # Keep the face embedding index/proposal sidecars consistent with the
    # headshot index (drop deleted crops; record assigned identityIds).
    if (hs_row_dirty or rear_dirty) and face_index.is_file():
        face_rows = _load_jsonl(face_index)
        assignment_by_rel = {
            str(a.get("relPath")): str(a.get("identityId") or "")
            for a in audit_rows
            if a.get("kind") == "headshot" and a.get("action") == "assign" and a.get("result") == "applied"
        }
        verified_by_rel = {
            str(a.get("relPath"))
            for a in audit_rows
            if a.get("kind") == "headshot" and a.get("action") == "verify" and a.get("result") == "applied"
        }
        new_face_rows = []
        for rec in face_rows:
            rel = str(rec.get("relPath") or "").replace("\\", "/")
            if rel in deleted_rels:
                continue
            if rel in assignment_by_rel and assignment_by_rel[rel]:
                rec["identityId"] = assignment_by_rel[rel]
            if rel in verified_by_rel:
                rec["verified"] = True
            new_face_rows.append(rec)
        _atomic_write_lines(face_index, new_face_rows)
        proposals_file = hs_root / "face_proposals.jsonl"
        if proposals_file.is_file():
            prop_rows = _load_jsonl(proposals_file)
            new_props = [r for r in prop_rows if str(r.get("relPath") or "").replace("\\", "/") not in deleted_rels]
            _atomic_write_lines(proposals_file, new_props)

    (backup_root / "audit.json").write_text(json.dumps({"summary": summary, "actions": audit_rows}, indent=1), encoding="utf-8")
    audit_ledger = data_root / "evidence_adjudication_log.jsonl"
    with audit_ledger.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"summary": summary, "at": _now()}, ensure_ascii=False) + "\n")
    print(json.dumps(summary, indent=1, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
