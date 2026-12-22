"""Pins the allowlisted shape of the GX10 inventory output (no PHI/secrets)."""
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load():
    spec = importlib.util.spec_from_file_location("gx10_inventory", ROOT / "scripts/gx10_inventory.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_inventory_writes_allowlisted_keys_only(tmp_path):
    mod = _load()
    assert mod.main(["--out-dir", str(tmp_path)]) == 0
    reports = sorted(tmp_path.glob("inventory-*.json"))
    assert len(reports) == 1
    data = json.loads(reports[0].read_text(encoding="utf-8"))
    assert set(data) == {"generatedAt", "systemd", "sockets", "containers", "gpu",
                         "disks", "memory", "dns", "counts"}
    assert set(data["counts"]) == {"services", "containers", "sockets"}
    for unit in data["systemd"]["critical"]:
        assert set(unit) <= {"name", "NRestarts", "Result", "UnitFileState"}
    allowed_dns = {"ocr.local", "hack.local", "gx10.local"}
    assert set(data["dns"]) == allowed_dns


def test_inventory_never_includes_paths_under_data_roots(tmp_path):
    mod = _load()
    mod.main(["--out-dir", str(tmp_path)])
    raw = sorted(tmp_path.glob("inventory-*.json"))[0].read_text(encoding="utf-8")
    assert "/home/flak3dd/ocrdocs/data" not in raw
    assert "/var/lib/ocrdocs-updater/backups" not in raw
