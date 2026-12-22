#!/usr/bin/env python3
"""Allowlisted host metrics for the off-host monitor (observe-only, 5 min cadence)."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

OUT = Path("/var/lib/gx10/metrics.json")
CRITICAL = (
    "ocrdocs-server.service", "ocrdocs-worker.service", "ocrdocs-update.timer",
    "jingwei.service", "caddy.service", "avahi-daemon.service",
    "gx10-mdns-aliases.service", "tailscaled.service", "docker.service",
)


def psi() -> float | None:
    try:
        for line in Path("/proc/pressure/memory").read_text().splitlines():
            if line.startswith("some "):
                for field in line.split():
                    if field.startswith("avg10="):
                        return float(field.split("=")[1])
    except OSError:
        pass
    return None


def failed_units() -> list[str]:
    try:
        out = subprocess.run(
            ["systemctl", "is-failed", *CRITICAL],
            capture_output=True, text=True, timeout=10, check=False,
        ).stdout
        return [line.strip() for line in out.splitlines() if line.strip().endswith(".service") or line.strip().endswith(".timer")]
    except (OSError, subprocess.TimeoutExpired):
        return []


def main() -> int:
    usage = shutil.disk_usage("/")
    mem = {}
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, _, rest = line.partition(":")
            if key in ("MemTotal", "MemAvailable"):
                mem[key] = int(rest.strip().split()[0]) // 1024
    except OSError:
        pass
    metrics = {
        "at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "diskUsedPct": round(usage.used / usage.total * 100, 1) if usage.total else 0.0,
        "memAvailablePct": round(mem.get("MemAvailable", 0) / mem.get("MemTotal", 1) * 100, 1),
        "memPsiAvg10": psi(),
        "failedCriticalUnits": failed_units(),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(metrics, sort_keys=True), encoding="utf-8")
    os.chmod(OUT, 0o644)
    print(json.dumps(metrics, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
