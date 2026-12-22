# GX10 host inventory and critical dependency map

Generated read-only by `scripts/gx10_inventory.py` (root on GX10). The raw JSON
lands in `/var/lib/gx10/inventory-<ts>.json` (0600, not committed); this page is
the curated, PHI-free summary. Snapshot: **2026-12-23 06:50 UTC**.

## Measured shape

| Item | Count / value |
|---|---|
| systemd services (all) | 304 |
| listening sockets | 100 |
| Docker containers | 17 (1 exited: `nemochonk`; `pf-sniper` previously unhealthy, unowned) |
| Disk `/` | 36.7 % used |
| Memory | 124,608 MiB total, 4,178 MiB available, 24,575 MiB swap (21,083 free) |
| GPU | NVIDIA GB10, 94 % utilisation (memory counters N/A in this driver mode) |
| DNS `ocr.local` / `hack.local` / `gx10.local` | all `192.168.1.229` |

Two consecutive runs produced the same allowlisted key shape and counts.
No environment values, data paths or document fields are stored.

## Critical units

| Unit | Active | Enabled | Restarts | Depends on | Failure effect | Expected recovery |
|---|---|---|---|---|---|---|
| `ocrdocs-server.service` | yes | yes | 0 | release tree, SQLite DB, Medicare index | OCRdocs UI/API down | systemd restart (3 s), release pointer rollback |
| `ocrdocs-worker.service` | yes | yes | 0 | GPU, server claim endpoint | scans queue instead of processing | restart; queue drains |
| `ocrdocs-update.timer/.path` | yes | yes | — | local bare repo, publisher task | new commits stop deploying | manual `systemctl start ocrdocs-update.service` |
| `jingwei.service` | yes | yes | 0 | Postgres container, Caddy, LLM profiles | Jingwei API/UI down | native systemd + in-process Autonomy Supervisor |
| `jingwei-backup.timer` | yes | yes | — | Docker Postgres, `deploy/backup.sh` | no fresh logical dump | run service on demand; backups keep 14 |
| `caddy.service` | yes | yes | 0 | host Caddyfile + conf.d | both `.local` front doors down | restart; config backup under `/var/backups` |
| `avahi-daemon` + `gx10-mdns-aliases` | yes | yes | 0 | LAN address / default route | `.local` names stop resolving | restart alias unit; reconciler re-checks |
| `tailscaled.service` | yes | yes | 0 | tailnet auth | extended-network access lost | restart; reconnect |
| `docker.service` | yes | yes | 0 | container images | Jingwei Postgres and others | restart; containers with restart policies recover |

## Known residual risks

- Single host: off-host backups (T12) mitigate data loss, not downtime.
- `pf-sniper` container is unhealthy and has no clear owner — operator decision
  needed before changing it.
- 4 GiB available memory is inside the guarded reserve; the autonomy capacity
  governor reports `constrained` and keeps headroom.
- GPU memory counters read `[N/A]` on this driver, so only utilisation is
  monitored.

## Reproduce

```bash
sudo python3 scripts/gx10_inventory.py            # writes /var/lib/gx10/inventory-<ts>.json
sudo python3 scripts/gx10_inventory.py --stdout   # also print the full allowlisted JSON
```
