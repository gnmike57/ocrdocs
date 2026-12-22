# GX10 off-host black-box monitor

`scripts/gx10_blackbox_monitor.ps1` runs on the Windows workstation as the
scheduled task `GX10BlackBoxMonitor` every two minutes. It is **observe-only**:
it never restarts, stops, or reconfigures any service or host file on GX10.

## What it checks

- **OCRdocs** (`ocr.local`): `/api/health` shape + status, the strict PHI-free
  health gate (`scripts/ocrdocs_health_gate.py`, `--mode deploy`) against the
  expected commit, deploy lag (`live build_commit` vs bare-repo `main` beyond
  `-DeployGraceSeconds`, default 900 s), publisher lag (local `main` vs bare
  `main` beyond `-PublisherGraceSeconds`, default 180 s), and bare-repo
  reachability. Freshness is derived from git committer ages, not the
  per-request `timestamp` field in `/api/health`.
- **Jingwei** (`hack.local`): `/api/health` (`ok`, `service`, `version`) and
  `/api/health/autonomy`. `db`/`http`/`disk` checks must be ok and fresh
  (`<= -JingweiCheckStaleSeconds`, default 90 s). The `llm` check is tracked as
  its own signal (`jingwei_llm_degraded`) so a degraded LLM profile alerts
  without being confused with core service health. Only the allowlisted summary
  is stored: `{ state, faults, checks: { name: { ok, ageSeconds } }, version }`;
  LLM `detail` strings are never read or written.
- **Off-host backup copies** (T12): if
  `%USERPROFILE%\.gx10-backups\manifest.json` exists, alerts
  `backup_copy_stale` when the newest `copiedAt` is older than 36 h (or the
  manifest is invalid). Before the manifest exists the state is `absent`
  (pending), not a failure.

## Signals and debounce

Signals: `ocr_health`, `ocr_deploy_lag`, `ocr_publisher_lag`,
`ocr_remote_unreachable`, `jingwei_health`, `jingwei_llm_degraded`,
`backup_copy_stale`.

- `-FailThreshold` (default 2) consecutive failures trigger an alert.
- Two consecutive OK observations clear an active alert and write a
  `RECOVERED` entry.
- While active, an alert is re-emitted at most every 6 h.
- State lives in `%LOCALAPPDATA%\GX10HealthMonitor\state.json` (written
  atomically). A corrupt state file is reset to empty with an `INFO state_reset`
  log line.
- If no Python interpreter can be resolved (`python`, then `py -3`, then
  `python3`), OCR observation fails with `monitor_python_missing`; never OK.

## Sinks

1. **Local allowlisted log + snapshot** in `-StateDir`
   (`%LOCALAPPDATA%\GX10HealthMonitor` by default): `alerts.log` and
   `status.json`. Only fixed labels, booleans, counts, integers, and sanitized
   commit/version tokens are stored. No PHI, no URLs, no secrets.
2. **Windows Event Log** source `GX10HealthMonitor` in the Application log
   (event id 5001 alert / 5002 recovery). When the source cannot be written the
   monitor records at most one `INFO eventlog_unavailable` line per day.
3. **Optional webhook**: set `"webhookUrl": "https://..."` in the untracked
   user config `%LOCALAPPDATA%\GX10HealthMonitor\config.json` (ACL restricted to
   the current user when first seen). The URL is never logged or written to
   status; snapshots report only `webhookConfigured: true/false`. Until a URL
   is configured the active sinks are the local log and Event Log.

## Modes

```powershell
# normal one-shot (what the scheduled task runs)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 -Once

# read-only snapshot against the current host, writes nothing
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 -DryRun

# built-in self-test (synthetic payloads, closed port, recovery, mock webhook, python-missing)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 -SelfTest

# register/remove the 2-minute task GX10BlackBoxMonitor
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 -InstallTask
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 -RemoveTask
```

`-InstallTask` uses `Register-ScheduledTask`: 2-minute repetition,
`StartWhenAvailable`, `MultipleInstances IgnoreNew`, 5-minute execution limit,
and battery-friendly settings. Run it once elevated so the Event Log source can
be created (`eventlog_source=created`); a non-elevated install still registers
the task and reports `eventlog_source=unavailable`.

## Verification

```powershell
Get-ScheduledTask -TaskName GX10BlackBoxMonitor | Get-ScheduledTaskInfo |
  Select-Object LastRunTime, LastTaskResult, NextRunTime
Get-Content "$env:LOCALAPPDATA\GX10HealthMonitor\status.json" -Raw
Get-Content "$env:LOCALAPPDATA\GX10HealthMonitor\alerts.log" -Tail 20

# synthetic failure into a scratch state dir (must write ALERT ocr_health)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\gx10_blackbox_monitor.ps1 `
  -Once -OcrHealthUrl http://127.0.0.1:9/api/health `
  -StateDir "$env:TEMP\gx10-monitor-demo" -FailThreshold 1
```

The live snapshot truthfully reports the actual state: a degraded Jingwei LLM
profile appears as the `jingwei_llm_degraded` signal rather than a forced
"healthy" summary.

## Host metrics (T11)

`scripts/gx10_host_metrics.py` runs from `gx10-host-metrics.timer` every five
minutes and writes `/var/lib/gx10/metrics.json` (0644) with only:
`at`, `diskUsedPct`, `memAvailablePct`, `memPsiAvg10`,
`failedCriticalUnits`. The monitor reads that one fixed path over one
`ssh -o BatchMode=yes gx10 'cat /var/lib/gx10/metrics.json'` command and adds
the `host_metrics` signal: stale >10 min, `host_disk_high` at >=90 %,
`host_mem_psi_high` at PSI avg10 >=25, `host_failed_units` when any allowlisted
critical unit is failed. Missing metrics is `pending`, not an alert. Synthetic
coverage is in `-SelfTest` (`host_metrics_ok`, `host_metrics_alerts`,
`host_metrics_stale`, 16/16 pass on 2026-12-23).

Contract coverage: `tests/deployment/blackboxMonitorContract.test.mjs`
(observe-only/no-restart assertions, allowlist checks, PowerShell parse, and
`-SelfTest` when PowerShell is present).
