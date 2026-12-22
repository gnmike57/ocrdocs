# Off-host backups (GX10 -> workstation)

The single GX10 host is still a single point of failure. `scripts/gx10_offhost_backup.ps1`
copies the newest **usable** OCRdocs SQLite backup and the newest Jingwei
PostgreSQL dump to this workstation, verifies them byte-for-byte, and keeps the
newest seven per service.

## Layout

```
%USERPROFILE%\.gx10-backups\
  manifest.json          # entries read by GX10BlackBoxMonitor (backup_copy_stale)
  backup.log             # allowlisted lines only (COPIED/NOOP/PRUNED/FAILED)
  ocrdocs\app-<ts>.db    # timestamped names, no PHI
  jingwei\<ts>.dump
```

## How it decides

- Source selection uses fixed SSH `BatchMode` commands (no data interpolated
  into shell): newest `app-*.db` under `/var/lib/ocrdocs-updater/backups`, newest
  `*.dump` under `/home/nick/projects/MERGED/data/backups/pg`.
- Source is made temporarily readable with `install -m 0644` into a unique
  `/tmp` name, copied with `scp`, then SHA-256 compared with the source's
  `sha256sum`. A mismatch fails the run and never updates the manifest.
- A file already present with the same name and matching on-disk SHA is a NOOP
  (no re-copy).
- Prune keeps the newest 7 per service by `copiedAt`; removed basenames are
  logged.

## Task

`GX10OffhostBackup`, daily at 04:10, `StartWhenAvailable`,
`MultipleInstances IgnoreNew`, installed with `-InstallTask` and removed with
`-RemoveTask`. `-SelfTest` exercises hash/truncation detection and the prune
keeper in a temp directory. `-Once` runs one pass.

## Verified 2026-12-23

| Check | Result |
|---|---|
| First pass | OCRdocs 727,896,064 B + Jingwei 118,656,640 B copied |
| SHA-256 | local == remote for both (`105d1735…`, `7d860e00…`) |
| Second pass | both NOOP; manifest rewritten with 3 entries |
| Truncation | SelfTest rejects a 32-byte copy of a 64-byte payload |
| Prune | SelfTest keeps exactly 7 of 9 |
| Task | installed, started manually, `LastTaskResult 0`, next run 04:10 |

## Drill from a copy (verified)

The copied OCRdocs file was scp'd back to
`/var/lib/ocrdocs-updater/restore-drills/incoming/app-copy.db` (0600) and run
with `--backup`: integrity ok, 13,710 documents, deploy gate ok, 41.75 s.

Copy a file from here to `/var/lib/ocrdocs-updater/restore-drills/incoming/`
(mode 0600) on GX10 and run the restore drill with `--backup <that path>`;
that proves the off-host bytes, not only the on-host ones.

## Why not more

These copies protect data, not uptime. A real second host or automated restore
promotion is still an operator decision.
