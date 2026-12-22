#!/usr/bin/env python3
"""Read-only GX10 host inventory (allowlisted).

Collects service/timer/socket/container/GPU/disk/DNS facts without reading
environment values, data directories or file contents. Writes JSON 0600 under
/var/lib/gx10/ and prints a short summary. No PHI or secrets.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

CRITICAL_UNITS = (
    "ocrdocs-server.service", "ocrdocs-worker.service", "ocrdocs-update.timer",
    "ocrdocs-update.path", "jingwei.service", "jingwei-backup.timer",
    "caddy.service", "avahi-daemon.service", "gx10-mdns-aliases.service",
    "tailscaled.service", "docker.service",
)
DNS_NAMES = ("ocr.local", "hack.local", "gx10.local")


def run(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def systemd_units(kind: str) -> list[dict]:
    raw = run(["systemctl", "list-units", f"--type={kind}", "--all", "--no-legend", "--plain"])
    units = []
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        units.append({"name": parts[0], "load": parts[1], "active": parts[2], "sub": parts[3]})
    return units


def unit_props(name: str) -> dict:
    raw = run(["systemctl", "show", name, "-p", "NRestarts", "-p", "Result", "-p", "UnitFileState"])
    out = {}
    for line in raw.splitlines():
        key, _, value = line.partition("=")
        if key in ("NRestarts", "Result", "UnitFileState"):
            out[key] = value
    return out


def timers() -> list[dict]:
    raw = run(["systemctl", "list-timers", "--all", "--no-legend", "--plain"])
    out = []
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            out.append({"unit": parts[-1]})
    return out


def listening_sockets() -> list[str]:
    raw = run(["ss", "-ltn"])
    out = set()
    for line in raw.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 4:
            local = parts[3]
            out.add(local.rsplit(":", 1)[0] + ":" + local.rsplit(":", 1)[-1])
    return sorted(out)


def containers() -> list[dict]:
    raw = run(["docker", "ps", "-a", "--format", "{{json .}}"])
    out = []
    for line in raw.splitlines():
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        out.append({"name": item.get("Names"), "image": item.get("Image"), "status": item.get("State")})
    return out


def gpu() -> list[dict]:
    raw = run(["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total",
               "--format=csv,noheader,nounits"])
    out = []
    for line in raw.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 4:
            out.append({"name": parts[0], "utilPct": parts[1], "memUsedMiB": parts[2], "memTotalMiB": parts[3]})
    return out


def disk() -> list[dict]:
    out = []
    seen = set()
    try:
        mounts = Path("/proc/mounts").read_text().splitlines()
    except OSError:
        return out
    for line in mounts:
        parts = line.split()
        if len(parts) < 2:
            continue
        mount = parts[1]
        if mount in seen or not mount.startswith("/"):
            continue
        seen.add(mount)
        try:
            usage = shutil.disk_usage(mount)
            pct = round(usage.used / usage.total * 100, 1) if usage.total else 0.0
            out.append({"mount": mount, "totalGiB": round(usage.total / 2**30, 1),
                        "usedPct": pct})
        except OSError:
            continue
    return out


def memory() -> dict:
    info = {}
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, _, rest = line.partition(":")
            if key in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
                info[key] = int(rest.strip().split()[0]) // 1024
    except OSError:
        pass
    return {k: f"{v} MiB" for k, v in info.items()}


def dns() -> dict:
    out = {}
    for name in DNS_NAMES:
        try:
            out[name] = socket.gethostbyname(name)
        except OSError:
            out[name] = None
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out-dir", default="/var/lib/gx10")
    parser.add_argument("--stdout", action="store_true", help="also print the JSON")
    args = parser.parse_args(argv)

    critical = []
    for unit in CRITICAL_UNITS:
        props = unit_props(unit)
        critical.append({"name": unit, **props})
    inventory = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "systemd": {
            "critical": critical,
            "services": systemd_units("service"),
            "timers": timers(),
        },
        "sockets": listening_sockets(),
        "containers": containers(),
        "gpu": gpu(),
        "disks": disk(),
        "memory": memory(),
        "dns": dns(),
        "counts": {
            "services": len(systemd_units("service")),
            "containers": len(containers()),
            "sockets": len(listening_sockets()),
        },
    }
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = out_dir / f"inventory-{stamp}.json"
    path.write_text(json.dumps(inventory, indent=2, sort_keys=True), encoding="utf-8")
    os.chmod(path, 0o600)
    print(json.dumps({"path": str(path), **inventory["counts"]}, sort_keys=True))
    if args.stdout:
        print(json.dumps(inventory, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
