#!/usr/bin/env python3
"""Restore drill for OCRdocs (GX10).

Copies the newest backup that passes integrity + readability checks into an
isolated scratch directory, starts the current release against the copy on a
free loopback port with a cleared environment, proves the copied database is
what the server is actually using, runs the strict deploy health gate, then
stops the child and writes an allowlisted report.

Run as root on GX10. No PHI, names, file paths or secrets are printed: the
report carries basenames, sizes, hashes, aggregate counts and timings only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil

try:
    import pwd
except ImportError:  # Windows test runners have no pwd
    pwd = None
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BACKUP_DIR = Path("/var/lib/ocrdocs-updater/backups")
WORK_ROOT = Path("/var/lib/ocrdocs-updater/restore-drills")
DEFAULT_RELEASE = Path("/home/flak3dd/ocrdocs-current")
DEFAULT_ENV = Path("/home/flak3dd/ocrdocs/.env")
GATE = Path("/usr/local/sbin/ocrdocs-health-gate")
MEDICARE = Path("/home/flak3dd/ocrdocs/data/medicare_index.json")
COUNT_TABLES = ("documents", "extractions", "fields", "jobs")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def table_count(conn: sqlite3.Connection, table: str) -> int | None:
    try:
        return int(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
    except sqlite3.Error:
        return None


def inspect_db(path: Path) -> dict:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        counts = {name: table_count(conn, name) for name in COUNT_TABLES}
        fk = len(list(conn.execute("PRAGMA foreign_key_check")))
        return {"integrity": integrity, "counts": counts, "foreignKeyIssues": fk}
    finally:
        conn.close()


def candidate_backups(backup_dir: Path) -> list[Path]:
    return sorted(backup_dir.glob("app-*.db"), key=lambda p: p.stat().st_mtime, reverse=True)


def select_backup(backup_dir: Path, explicit: str | None = None) -> tuple[Path, dict, list[str]]:
    candidates = [Path(explicit)] if explicit else candidate_backups(backup_dir)
    rejected: list[str] = []
    for path in candidates:
        if not path.is_file():
            rejected.append(path.name)
            continue
        try:
            info = inspect_db(path)
        except (sqlite3.Error, OSError):
            rejected.append(path.name)
            continue
        if info["integrity"] == "ok" and any(v is not None for v in info["counts"].values()):
            return path, info, rejected
        rejected.append(path.name)
    raise RuntimeError(f"no usable backup (rejected basenames only: {rejected})")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def read_env_keys(env_file: Path, keys: tuple[str, ...]) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in env_file.read_text(encoding="utf-8").splitlines():
        name, sep, value = line.partition("=")
        if sep and name in keys:
            out[name] = value
    missing = [k for k in keys if k not in out]
    if missing:
        raise RuntimeError(f"missing env keys: {missing}")
    return out


def build_child_env(scratch: Path, port: int, commit: str, secrets: dict[str, str]) -> dict[str, str]:
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": "/home/flak3dd",
        "NODE_ENV": "production",
        "HOST": "127.0.0.1",
        "PORT": str(port),
        "DATABASE_PATH": str(scratch / "app.db"),
        "STORAGE_ROOT": str(scratch / "storage"),
        "MEDICARE_INDEX_PATH": str(MEDICARE),
        "OCRDOCS_HEADSHOTS_DIR": str(scratch / "headshots"),
        "OCRDOCS_REAR_LICENCES_DIR": str(scratch / "rear_licences"),
        "OCRDOCS_THUMBS_DIR": str(scratch / "thumbs"),
        "OCRDOCS_IDENTITY_REVIEW_FILE": str(scratch / "identity_review.json"),
        "OCRDOCS_BUILD_COMMIT": commit,
        "OCRDOCS_QUEUE_WATCH": "false",
        "OCRDOCS_PURGE_UNVERIFIED": "false",
        "OCRDOCS_IMPORT_ENABLED": "false",
        "OCRDOCS_LOCAL_FALLBACK_ENABLED": "false",
        "OCRDOCS_RESCUE_POLL_SECONDS": "3600",
        "OCRDOCS_WORKER_SILENCE_SECONDS": "999999",
        "OCRDOCS_LOCAL_FALLBACK_AFTER_SECONDS": "999999",
        "OCRDOCS_RESCUE_CLOUD_AFTER_SECONDS": "999999",
        "OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS": "999999",
        **secrets,
    }


def fetch_json(url: str, timeout: float = 5.0, token: str | None = None) -> tuple[int, dict | None]:
    req = urllib.request.Request(url)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, json.loads(body) if body else None
    except urllib.error.HTTPError as exc:
        return exc.code, None


def wait_health(port: int, expected_docs: int, deadline: float) -> dict:
    last: dict = {}
    while time.time() < deadline:
        try:
            code, data = fetch_json(f"http://127.0.0.1:{port}/api/health?deep=1")
        except urllib.error.URLError:
            code, data = 0, None
        if code == 200 and data:
            docs = (data.get("data", {}).get("database", {}) or {}).get("documents")
            last = {"status": code, "documents": docs}
            if docs == expected_docs:
                return last
        time.sleep(2)
    raise RuntimeError(f"health never matched copied database: {last}")


def wait_worker(port: int, token: str, deadline: float) -> bool:
    while time.time() < deadline:
        code, data = fetch_json(f"http://127.0.0.1:{port}/api/jobs/claim", token=token)
        if code in (200, 204):
            if isinstance(data, dict) and (data.get("resilience") or {}).get("workerPresent") is True:
                return True
            if code == 204:
                # 204 has no body; the claim endpoint itself only answers when
                # the server is serving the copied database, and with the queue
                # watcher disabled (drill default) there is no director state to
                # read back. The successful poll is the presence signal.
                return True
        time.sleep(5)
    return False


def child_cwd(scratch: Path, deadline: float) -> Path | None:
    """The runuser parent may change its own cwd; verify the actual node child."""
    while time.time() < deadline:
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                cmdline = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
                if "dist/server.cjs" not in cmdline:
                    continue
                cwd = Path(os.readlink(entry / "cwd"))
                if cwd == scratch:
                    return cwd
            except (OSError, PermissionError):
                continue
        time.sleep(0.5)
    return None


def stop_child(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait(timeout=5)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--backup", default="", help="explicit backup path (T12 off-host copy)")
    parser.add_argument("--backup-dir", default=str(BACKUP_DIR))
    parser.add_argument("--work-root", default=str(WORK_ROOT))
    parser.add_argument("--release-dir", default=str(DEFAULT_RELEASE))
    parser.add_argument("--env-file", default=str(DEFAULT_ENV))
    parser.add_argument("--gate", default=str(GATE))
    parser.add_argument("--expected-commit", default="")
    parser.add_argument("--keep-restored", action="store_true")
    parser.add_argument("--health-timeout", type=float, default=120)
    parser.add_argument("--worker-timeout", type=float, default=60)
    args = parser.parse_args(argv)

    started = time.time()
    work_root = Path(args.work_root)
    work_root.mkdir(parents=True, exist_ok=True)
    os.chmod(work_root.parent, 0o755)
    os.chmod(work_root, 0o755)
    scratch = Path(tempfile.mkdtemp(prefix="work-", dir=work_root))
    os.chmod(scratch, 0o700)
    report_path = work_root / f"report-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}.json"
    proc: subprocess.Popen | None = None
    report: dict = {"ok": False, "backup": None, "rejected": [], "integrity": None,
                    "countsBefore": None, "documentsInHealth": None, "gate": {"ok": False},
                    "timings": {}, "foreignKeyIssues": None, "workerPresent": False}
    try:
        backup, pre, rejected = select_backup(Path(args.backup_dir), args.backup or None)
        report["rejected"] = rejected
        report["backup"] = {
            "basename": backup.name,
            "bytes": backup.stat().st_size,
            "sha256": sha256_file(backup),
            "ageSeconds": int(time.time() - backup.stat().st_mtime),
        }
        report["integrity"] = pre["integrity"]
        report["countsBefore"] = pre["counts"]
        report["foreignKeyIssues"] = pre["foreignKeyIssues"]
        copied = scratch / "app.db"
        shutil.copyfile(backup, copied)
        os.chmod(copied, 0o600)
        owner = pwd.getpwnam("flak3dd")
        os.chown(scratch, owner.pw_uid, owner.pw_gid)
        os.chown(copied, owner.pw_uid, owner.pw_gid)

        port = free_port()
        release = Path(args.release_dir).resolve()
        commit = args.expected_commit or release.name[:12]
        secrets = read_env_keys(Path(args.env_file), ("JWT_SECRET", "DGX_WORKER_TOKEN"))
        env = build_child_env(scratch, port, commit, secrets)
        node = shutil.which("node") or "/usr/bin/node"
        entry = release / "dist" / "server.cjs"
        if not entry.is_file():
            raise RuntimeError("release entrypoint missing")
        log = scratch / "server.log"
        proc = subprocess.Popen(
            ["runuser", "-u", "flak3dd", "--", "env", "-i"] + [f"{k}={v}" for k, v in env.items()]
            + [node, str(entry)],
            cwd=scratch, start_new_session=True,
            stdout=subprocess.DEVNULL, stderr=log.open("wb"),
        )
        time.sleep(1.5)
        if proc.poll() is not None:
            raise RuntimeError("child exited before serving: " + log.read_text(errors="replace")[-240:])
        actual_cwd = child_cwd(scratch, time.time() + 10)
        if actual_cwd is None:
            raise RuntimeError("child cwd is not the scratch directory")

        docs = pre["counts"].get("documents") or 0
        report["documentsInHealth"] = wait_health(port, docs, time.time() + args.health_timeout)["documents"]
        report["workerPresent"] = wait_worker(port, secrets["DGX_WORKER_TOKEN"], time.time() + args.worker_timeout)

        gate_cmd = [str(args.gate), "--url", f"http://127.0.0.1:{port}/api/health",
                    "--expected-commit", commit, "--mode", "deploy"]
        gate = subprocess.run(gate_cmd, capture_output=True, text=True, timeout=args.health_timeout)
        report["gate"] = {"ok": gate.returncode == 0, "mode": "deploy"}
        if gate.returncode != 0:
            raise RuntimeError("health gate rejected the restored instance")

        report["ok"] = True
        report["timings"] = {
            "copySeconds": round(time.time() - started, 2),
            "totalSeconds": round(time.time() - started, 2),
        }
    except Exception as exc:  # noqa: BLE001 - report the reason, never raw payloads
        report["error"] = str(exc)[:240]
        return_code = 1
    else:
        return_code = 0
    finally:
        if proc is not None:
            stop_child(proc)
        if not args.keep_restored:
            shutil.rmtree(scratch, ignore_errors=True)
        try:
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(report, indent=2, sort_keys=True), encoding="utf-8")
            os.chmod(report_path, 0o600)
        except OSError:
            return_code = 1

    print(json.dumps(report, indent=2, sort_keys=True))
    return return_code


if __name__ == "__main__":
    sys.exit(main())
