# GX10 restore drill — runbook and measured result

`scripts/ocrdocs_restore_drill.py` proves that the newest usable backup can
actually serve OCRdocs: it copies the backup into an isolated scratch directory,
starts the **current release** against the copy, verifies the database the
server reports is the copied one, runs the strict deploy health gate, and stops
the child again. The live service and live database are never touched.

Run as root on GX10 (the report is written root-only):

```bash
sudo python3 scripts/ocrdocs_restore_drill.py \
  --expected-commit "$(basename "$(readlink -f /home/flak3dd/ocrdocs-current)" | cut -c1-12)"
```

Useful flags: `--backup <path>` (T12 off-host copy), `--keep-restored` (inspect
the scratch instance), `--health-timeout`, `--worker-timeout`.

## What it checks

1. Backup selection: `app-*.db` newest-first under
   `/var/lib/ocrdocs-updater/backups`; each candidate must pass
   `PRAGMA integrity_check = ok` and expose readable aggregate counts.
   Rejected candidates are reported by basename only.
2. Copy: SHA-256 plus byte size; scratch lives under
   `/var/lib/ocrdocs-updater/restore-drills/work-<random>/`, `app.db` mode 0600.
3. Isolation: the child gets a built-from-scratch environment (`env -i`), runs
   as `flak3dd`, `HOST=127.0.0.1` on an ephemeral port, `DATABASE_PATH` and
   every storage path inside scratch, queue watcher/import/purge/rescue timers
   disabled, `MEDICARE_INDEX_PATH` read-only. The node child's `/proc/<pid>/cwd`
   is verified to be the scratch directory.
4. Data truth: `/api/health?deep=1` must report the same `documents` count as
   the copied database.
5. Worker reachability: one `GET /api/jobs/claim` with the live worker token
   (a 200 or 204 proves the endpoint serves the scratch copy; the claim touches
   only scratch).
6. Gate: installed `ocrdocs-health-gate --mode deploy --expected-commit <release>`
   must exit 0.
7. Cleanup: SIGTERM then SIGKILL, scratch removed unless `--keep-restored`;
   report JSON `0600` with basename/size/SHA-256/age, counts, gate verdict,
   timings. No names, identifiers, field values, paths or secrets.

## Measured run (2026-12-23, GX10)

| Item | Result |
|---|---|
| Selected backup | newest `app-20261222T193149Z.db`, 727,896,064 B, SHA-256 `105d1735…e2dd0`, age ~16 min |
| Integrity | `ok` |
| Counts before | documents 13,710 · extractions 9,853 · fields 972,099 · jobs 14,966 |
| Documents reported by restored server | 13,710 (exact match) |
| `workerPresent` after claim | true |
| Deploy gate | `ok: true` |
| Foreign-key issues in backup | 4 (pre-existing data fact, not a drill failure) |
| Duration | 32.1 s (copy + start + health + gate) |
| Live service before/after | commit `6bfbb80`, status `ok`, documents 13,710, critical invalid 0, warnings `[]` |

Exit status 0, report written under `/var/lib/ocrdocs-updater/restore-drills/`.
The previous failed attempts and their causes are recorded in the execution
ledger of `docs/GX10_95_PLUS_EPIC_PLAN.md` (scratch-parent traversal, child cwd,
worker-presence observability).

## Interpreting failures

- `no usable backup` — every candidate failed integrity or could not be read;
  inspect the newest backup source and the updater's backup step.
- `child exited before serving` — the error carries the tail of the child's
  log; usually a missing env key or release entrypoint.
- `health never matched copied database` — the child opened another database
  (check `DATABASE_PATH` and cwd) or the backup changed underneath the drill.
- `health gate rejected` — the restored instance is not deploy-healthy even
  though it started; the gate's own labels identify the failed check.

Off-host proof: copy a T12 file from `%USERPROFILE%\.gx10-backups\ocrdocs\` to
`/var/lib/ocrdocs-updater/restore-drills/incoming/` (mode 0600) and run with
`--backup <that path>`.
