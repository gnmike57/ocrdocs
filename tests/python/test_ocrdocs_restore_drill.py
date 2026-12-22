"""Unit tests for the GX10 restore drill (synthetic databases only)."""
import importlib.util
import sqlite3
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load():
    spec = importlib.util.spec_from_file_location("ocrdocs_restore_drill", ROOT / "scripts/ocrdocs_restore_drill.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_db(path: Path, documents: int = 2) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.executescript(
            """
            CREATE TABLE documents (id INTEGER PRIMARY KEY);
            CREATE TABLE extractions (id INTEGER PRIMARY KEY);
            CREATE TABLE fields (id INTEGER PRIMARY KEY);
            CREATE TABLE jobs (id INTEGER PRIMARY KEY);
            """
        )
        conn.executemany("INSERT INTO documents (id) VALUES (?)", [(i,) for i in range(documents)])
        conn.execute("INSERT INTO jobs (id) VALUES (1)")
        conn.commit()
    finally:
        conn.close()


def _corrupt(path: Path) -> None:
    path.write_bytes(b"not a sqlite database at all")


def test_select_backup_prefers_newest_valid(tmp_path):
    mod = _load()
    old = tmp_path / "app-20260101T000000Z.db"
    new = tmp_path / "app-20260102T000000Z.db"
    _make_db(old)
    _make_db(new)
    time.sleep(0.01)
    new.touch()
    chosen, info, rejected = mod.select_backup(tmp_path)
    assert chosen == new
    assert info["integrity"] == "ok"
    assert info["counts"]["documents"] == 2
    assert rejected == []


def test_select_backup_skips_corrupt_and_reports_basename_only(tmp_path):
    mod = _load()
    bad = tmp_path / "app-bad.db"
    good = tmp_path / "app-good.db"
    _make_db(good)
    _corrupt(bad)
    old = time.time() - 60
    bad.touch()
    good.touch()
    bad_time = old
    good_time = old - 10
    import os
    os.utime(bad, (bad_time, bad_time))
    os.utime(good, (good_time, good_time))
    chosen, _, rejected = mod.select_backup(tmp_path)
    assert chosen == good
    assert rejected == [bad.name]
    assert str(tmp_path) not in " ".join(rejected)


def test_build_env_is_isolated_and_has_no_live_paths(tmp_path):
    mod = _load()
    env = mod.build_child_env(tmp_path, 4321, "abc123", {"JWT_SECRET": "s", "DGX_WORKER_TOKEN": "t"})
    assert env["DATABASE_PATH"] == str(tmp_path / "app.db")
    assert env["HOST"] == "127.0.0.1"
    assert env["PORT"] == "4321"
    assert env["OCRDOCS_BUILD_COMMIT"] == "abc123"
    assert env["OCRDOCS_WORKER_SILENCE_SECONDS"] == "999999"
    assert env["OCRDOCS_QUEUE_WATCH"] == "false"
    assert "OCRDOCS_IMPORT_ROOT" not in env


def test_read_env_keys_never_returns_other_values(tmp_path):
    mod = _load()
    env_file = tmp_path / ".env"
    env_file.write_text("JWT_SECRET=a\nDGX_WORKER_TOKEN=b\nOTHER=c\n", encoding="utf-8")
    keys = mod.read_env_keys(env_file, ("JWT_SECRET", "DGX_WORKER_TOKEN"))
    assert keys == {"JWT_SECRET": "a", "DGX_WORKER_TOKEN": "b"}
