"""T6 isolation: au_field_extractor is stdlib-only and re-exported by ocr_spark_engine."""
import importlib
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts"


def _load(name):
    sys.path.insert(0, str(SCRIPTS))
    try:
        return importlib.import_module(name)
    finally:
        sys.path.remove(str(SCRIPTS))


def test_extractor_imports_without_torch_or_heavy_deps(monkeypatch):
    for mod in ("torch", "cv2", "pandas", "duckdb", "pypdfium2"):
        monkeypatch.setitem(sys.modules, mod, None)
    ext = _load("au_field_extractor")
    assert len(ext.BANK_FIELD_PATTERNS) == 60
    assert ext.validate_australian_abn("51 824 753 556") is True
    out = ext.extract_australian_banking_fields("ABN 51 824 753 556. BSB 062-000")
    assert out["fields"]["abn"] == "51 824 753 556"
    assert out["valid_abn"] is True and out["valid_bsb"] is True


def test_engine_reexports_extractor_names():
    pytest.importorskip("torch")
    pytest.importorskip("duckdb")
    engine = _load("ocr_spark_engine")
    ext = _load("au_field_extractor")
    assert engine.extract_australian_banking_fields is ext.extract_australian_banking_fields
    assert engine.BANK_FIELD_PATTERNS is ext.BANK_FIELD_PATTERNS
    assert engine.validate_australian_abn is ext.validate_australian_abn
