# ocr.local always-healthy + continuous live update plan

> Converted to the execution-ready epic plan: `docs/OCR_LOCAL_LIVE_UPDATING_EPIC_PLAN.md` (evidence ledger, decisions, line-anchored tickets, gates, scrutiny and refinement protocol). This file remains the concise status/plan summary.
>
> **Execution status (2026-12-22):** implemented and verified live — critical-fields review queue deployed and warning cleared to `invalid: 0`; strict health gate helper active; 3-minute updater timer + `ocrdocs-update.path` push trigger active; Windows `OCRDocsLivePublisher` scheduled task auto-pushing `main`; stale watchdog/mDNS units removed; `/api/health` top status/data status `ok`, warnings `[]`, worker live. The analysis below is the historical pre-implementation baseline; see epic plan §10 for execution close-out and refinement log.

Date: 2026-12-22 (read-only investigation; no live changes made)
Scope: `ocr.local` (GX10) application server, worker, updater, watchdog, DNS/ingress,
and release flow. This document is a plan; it does not install, restart, push, or
change live data by itself.

## 1. Answer: is it running perfectly and updating live ongoing?

**Short answer: the application is up and the 15-minute updater is working, but it
is not yet "perfect" or continuously self-updating from your workspace.**

### 1.1 What is working right now (measured 2026-12-22 ~08:29 AEDT)

| Area | Measured state |
|---|---|
| `ocr.local` DNS | mDNS resolves to `192.168.1.229` via `gx10-mdns-aliases.service` + `avahi-publish` |
| `http://ocr.local/` | HTTP 200 via Caddy `:80` reverse proxy to `127.0.0.1:3000` |
| `http://ocr.local/api/health` | HTTP 200; `status: "ok"`; worker live; resilience enabled |
| Direct service health | `http://127.0.0.1:3000/api/health` 200; raw `100.67.13.78:3000` 200 |
| `ocrdocs-server.service` | active (started 08:16:59 AEDT) |
| `ocrdocs-worker.service` | active; DGX worker polling `127.0.0.1:3000`; `workerPresent: true`, poll age ~4s |
| Database | 13,710 documents (9,592 extracted / 4,118 failed); 14,966 jobs (9,795 completed / 5,171 failed; queued 0 / processing 0); 13,435 queue docs |
| Originals check | 13,710 checked / **0 missing** |
| Medicare | loaded; source exists; 3,532 patients; 3,532 source rows |
| Live build | `build_commit: adac2b820c7cb57ab8f897c755d7d5388414d32d`; `/home/flak3dd/ocrdocs-current` -> release `adac2b8…` |
| Updater timer | `ocrdocs-update.timer` enabled + active; `OnUnitActiveSec=15min`, `RandomizedDelaySec=90s`, `Persistent=true`; last trigger 08:18:07, next 08:33:42 AEDT |
| Updater last run | exit 0 at 08:18:09; fetched `main` from `/home/nick/ocrdocs-push.git`; HEAD `adac2b8`; already current |
| Updater mechanism | root-owned oneshot, flock, isolated `nobody` builder, `npm ci` + `lint` + `build`, verified SQLite backup before switch, atomic symlink, health check, automatic restore of previous release, worker drain before restart, 3-release retention |
| Release pointers | `last-good-release` = `adac2b8…`; `previous-release` = `c7a5830…`; 3 releases present |
| Caddy / firewall | Caddy listens `:80` and proxies `http://ocr.local` -> `127.0.0.1:3000`; UFW allows 80/3000 on LAN/private/tailscale |

### 1.2 Gaps preventing "running perfectly and updating live ongoing"

1. **Health data block is degraded.** `/api/health` top-level `status` is `ok`, but
   `data.status` is `degraded` with warning `critical_fields_need_review`:
   `criticalFields = { valid: 1518, invalid: 145, protectedInvalid: 0, empty: 23065 }`.
   Invalid breakdown: DOB shape 103, Australian bank account shape 40, BSB shape 2.
   The app is serving, but this is an open data-quality warning, not an all-green
   health state.
2. **Live is not on the latest local `main`.** At investigation local `main` was at
   `7b34c75` with `1831f06` and `7b34c75` ahead of the on-host push repo, which is
   still at `adac2b8`; this plan adds one more docs-only commit on top. Those commits
   are docs/tools/tests only (no runtime server change), but the process gap is real:
   committing to local `main` does **not** update live. A manual
   `git push gx10:/home/nick/ocrdocs-push.git main` is still required.
3. **No automatic development-to-release sync.** The updater only fetches the
   on-host bare repo `/home/nick/ocrdocs-push.git`. `origin` is
   `ttfwap-lang/ocrdocs` on GitHub, where push access has been unavailable, so
   neither GitHub nor a local hook/scheduled job currently mirrors `main` to the
   updater source.
4. **Updater health gate is too shallow.** `health_matches_commit` only checks
   HTTP 200 and that the JSON contains the expected `build_commit` substring. It
   does not require `status == ok`, `data.originalFiles.missing == 0`, Medicare
   loaded, worker live, resilience enabled, or acceptable warnings. A broken-data
   or worker-dead release could pass if the build marker matches. The health check
   also uses the cached deep data block, and does not call `?deep=1` after switch.
5. **Host watchdog is not installed/running.** `ocrdocs-watchdog.timer` is
   `disabled`/`inactive`; `ocrdocs-watchdog.service` is missing on the host;
   `/usr/local/sbin/ocrdocs-watchdog` is absent. Root causes:
   - `systemd-analyze verify` fails on `deploy/ocrdocs-watchdog.service` because
     `Documentation=docs/OCR_LOCAL_RESILIENCE.md` is parsed as an invalid URL and
     `ExecStart=/usr/local/sbin/ocrdocs-watchdog` does not exist;
   - the updater's `refresh_control_plane` refreshes unit files but never installs
     the watchdog script, so the service unit can never pass verification.
   Therefore the documented host-level self-healing, daily verified backup, and
   queue-depth alerting layer is not active.
6. **Update latency is up to ~16 minutes.** The 15-minute timer plus 90-second
   random jitter means a push can wait ~15–16 minutes before building; there is no
   push-triggered deployment. Worker refresh after switch can additionally wait
   up to 10 minutes for `processing` jobs to drain (intentional safety behavior).
7. **mDNS cleanup footgun.** `ocrdocs-mdns-alias.service` is disabled/inactive and
   still points at an old address `192.168.4.103`; current resolution works only
   because `gx10-mdns-aliases.service` publishes `ocr.local` to `192.168.1.229`.
   If the dynamic publisher is disabled, the old unit would publish the wrong IP.
8. **HTTPS and alternate hostname are not served.** `https://ocr.local/` is
   connection-refused (Caddy has `auto_https off` and only an HTTP `ocr.local`
   block); `ocrdocs.local` does not resolve. If the intended contract is HTTP LAN
   only this is fine but should be documented; if HTTPS is required it needs an
   explicit ingress plan.
9. **Operational housekeeping.** The updater log is 2.2 MB / 23,086 lines and has
   no visible logrotate policy; there are 10 historical `ERROR` lines in the log
   (latest 2026-12-21 15:40, before the current successful 22:00 install). Add
   rotation and a current health/status summary for operators.

## 2. Target state ("perfectly healthy + continuous live update")

`ocr.local` is considered healthy when all of these hold simultaneously:

- `GET http://ocr.local/` and `GET http://ocr.local/api/health` return 200 from LAN;
- `/api/health` has `status == "ok"`, `data.status == "ok"`, `data.warnings == []`,
  `data.originalFiles.missing == 0`, `data.jobs.queued == 0` and
  `data.jobs.processing == 0` at idle, Medicare loaded/source present, worker
  services live, resilience enabled;
- the running `build_commit` equals the current `main` commit at the release
  source, and `ocrdocs-current` points to that release;
- an approved push to `main` reaches live within the chosen latency target
  (recommended ≤ 3 minutes; timer fallback ≤ 5 minutes) with no manual SSH step;
- a failed build or unhealthy release leaves the previous release serving and
  writes a clear aggregate failure record; worker restart waits for its queue to
  drain; a verified SQLite backup exists before every switch;
- watchdog timer is enabled, runs every ~2 minutes, its status JSON is fresh with
  `severity: ok`, and it can restart/recover server, node, worker, and daily
  backup;
- `ocr.local` resolves to the current LAN address through one owner (no stale
  competing publisher), and the chosen HTTP/HTTPS endpoint contract is documented;
- health and updater logs are rotated, and no known warning or stale release is
  left unexplained.

## 3. Implementation plan

### Phase 0 — Freeze the baseline (safe, read-only)

1. Record current live build, `/api/health` aggregate snapshot, updater symlink
   targets, timer next-run, and DB counts.
2. Keep a pre-change verified SQLite backup (`/var/lib/ocrdocs-updater/backups/`)
   and note existing quarantine/backups from the queue cleanup must not be touched.
3. Confirm no updater or worker job is in progress (`queued=0`, `processing=0`,
   updater lock free) before each release.
4. Preserve pre-existing local worktree edits; release flow only pushes committed
   `main`, never dirty worktree files.

### Phase 1 — Make source-to-live sync automatic (choose one canonical source)

**Recommended (long-term clean): restore GitHub `ttfwap-lang/ocrdocs` write access**
1. Provision a write credential for the development machine (repository deploy
   key with write access or fine-grained token stored outside the repo).
2. Verify `git push origin main` succeeds; publish current local `main`
   (`7b34c75` or newer approved commit).
3. Remove the temporary `/etc/systemd/system/ocrdocs-update.service.d/repo.conf`
   override; set `/etc/default/ocrdocs-update` `OCRDOCS_UPDATE_REPO` to the
   canonical GitHub repo (updater only needs read access).
4. Add a local pre-push/CI gate on `main`: run `npm run lint` and `npm run build`
   (or at minimum `npm run lint` plus deployment/unit tests) before push. Note:
   the full test suite has a known unrelated Python `torch` parity failure on this
   machine; either fix the test environment or explicitly scope the pre-push gate
   so it is meaningful and green.

**Fallback (works today with existing infrastructure): automate the on-host bare repo**
1. Keep updater source `/home/nick/ocrdocs-push.git` and add a Windows scheduled
   task or repository `post-commit`/`pre-push` helper `scripts/publish_live.ps1`
   that:
   - checks local `main` is ahead of the bare repo and the worktree is not being
     force-pushed;
   - runs the agreed local gates;
   - pushes fast-forward only: `git push gx10:/home/nick/ocrdocs-push.git main`;
   - writes a small local status/log and never pushes other branches or tags.
2. Document that `main` is the sole live release branch and require review before
   merging to it. This closes the current gap where local `main` is ahead of the
   bare repo.

### Phase 2 — Reduce deployment latency and trigger immediately

1. Change `deploy/ocrdocs-update.timer` from 15 minutes to **2–3 minutes**
   (`OnUnitActiveSec=3min`, `RandomizedDelaySec=20s`, keep `Persistent=true` and
   `Unit=ocrdocs-update.service`). Keep the lock in the updater so overlapping
   runs skip safely.
2. Add an immediate trigger path for pushes:
   - **Preferred:** a root-owned systemd `.path` unit watching
     `/home/nick/ocrdocs-push.git/refs/heads/main` (or the GitHub fetch ref)
     that starts `ocrdocs-update.service` asynchronously; or
   - a post-receive hook in the bare repo that calls a narrowly scoped
     `sudoers` rule for `systemctl start --no-block ocrdocs-update.service`.
   The timer remains the fallback. Debounce bursts (e.g., 5s) and let the existing
   `flock` prevent overlap.
3. Keep worker safety behavior: server switches immediately after health gate, worker
   restarts only when `jobs.status='processing'` is zero; if busy, set pending marker
   and refresh on the next pass. Log the pending/retry state clearly.
4. Update `tests/deployment/autoUpdateContract.test.mjs` expectations for the new
   timer/path/hook configuration.

### Phase 3 — Strengthen the updater's health gate (fail closed on bad data)

Replace the current substring check in `scripts/ocrdocs-auto-update.sh` with a
small Python JSON validator (no PHI; reads `http://127.0.0.1:3000/api/health` only)
used by both `wait_for_health` and `recover_previous_if_unhealthy`:

Required after switch:
- HTTP 200 and valid JSON;
- `status == "ok"`;
- `build_commit == expected commit`;
- `data.originalFiles.missing == 0`;
- `data.medicare.loaded == true` and `data.medicare.sourceExists == true`;
- `services.dgx_worker.mode == "live"` (or configured worker service active);
- `resilience.enabled == true`;
- `data.database.documents > 0` (and no unexpected massive drop versus pre-switch
  backup count; use a conservative threshold instead of exact equality because
  legitimate uploads/deletes can occur);
- `data.warnings`: strict target is `[]`; during the transition before Phase 4 is
  complete, allow only the explicitly named `critical_fields_need_review` warning
  via a root-owned config flag, with a log line so it is visible. Remove the
  allowlist after Phase 4.

Also add a fresh deep check after promotion: call `/api/health?deep=1` (forces a new
originals stat) with a bounded timeout, or rely on the cached block plus watchdog's
independent check; log aggregate counts only. Keep rollback behavior unchanged:
failure at any gate restores `previous-release`, server restarts on previous
commit, and the failed build never replaces `last-good-release`.

Add contract/unit tests for the validator using fixture JSON (ok, degraded, missing
originals, wrong commit, worker not live, timeout, malformed JSON) in
`tests/deployment/`.

### Phase 4 — Clear the data-quality warning (`critical_fields_need_review`)

1. Produce an aggregate report by field/reason (no patient values in chat/docs):
   currently 145 invalid = DOB shape 103, account shape 40, BSB shape 2, out of
   1,663 non-empty audited critical fields; 23,065 empty placeholders.
2. Review the 145 rows in the UI / approved review workflow (or an approved
   idempotent repair script using the existing `scripts/audit_critical_fields.py`
   pattern with a verified SQLite backup and no PHI in logs).
3. Correct genuinely wrong values via human-corrected fields or mark documented
   exceptions only through an approved policy; never fabricate values or silently
   suppress warnings.
4. Re-run `scripts/audit_critical_fields.py --apply` with backup after review;
   verify invalid count drops to 0 and `/api/health` returns `data.status: "ok"`,
   `warnings: []`.
5. Only after this passes, tighten the Phase 3 gate to zero allowed warnings.

### Phase 5 — Install and fix the host watchdog

1. Fix `deploy/ocrdocs-watchdog.service` and `.timer`: replace the invalid relative
   `Documentation=docs/OCR_LOCAL_RESILIENCE.md` with a valid URL or remove it, so
   `systemd-analyze verify` is clean.
2. Fix `scripts/ocrdocs-auto-update.sh::refresh_control_plane` to install and
   syntax-check `scripts/ocrdocs-watchdog.sh` as `/usr/local/sbin/ocrdocs-watchdog`
   (root-owned mode 0755, `bash -n` before install) **before** running
   `systemd-analyze verify` on watchdog units, then daemon-reload and ensure
   `ocrdocs-watchdog.timer` is enabled/started.
3. Run `scripts/install_ocrdocs_resilience.sh` or the next updater cycle to install
   `/usr/local/sbin/ocrdocs-watchdog`, `ocrdocs-watchdog.service`,
   `/etc/default/ocrdocs-watchdog`, and enable `ocrdocs-watchdog.timer`.
4. Validate watchdog:
   - `systemctl list-timers ocrdocs-watchdog.timer` shows a next tick;
   - `/var/lib/ocrdocs-updater/watchdog-status.json` has `severity: "ok"` and fresh
     `checked_at`;
   - daily verified backup appears under `/var/lib/ocrdocs-updater/backups/watchdog-*.db`
     and rotates by the configured keep count;
   - controlled maintenance test: stop the worker and confirm the watchdog restarts
     it within one or two cycles; verify no data mutation. Test the server-restart
     path only in a controlled window with prior approval.
5. Retire or fix the stale `ocrdocs-mdns-alias.service` (old IP `192.168.4.103`,
   disabled). Keep `gx10-mdns-aliases.service` as the single dynamic publisher for
   `ocr.local` and verify after a DHCP lease change / reboot that `ocr.local`
   resolves to the current LAN IP.

### Phase 6 — Ingress, logging, and observability clean-up

1. Document the endpoint contract: currently supported is `http://ocr.local/` and
   `http://ocr.local:3000/` on LAN/Tailscale; `https://ocr.local/` is not served and
   `ocrdocs.local` does not resolve. If HTTPS is required, add an explicit Caddy TLS
   block with a trusted certificate (or Tailscale TLS) and firewall rule; otherwise
   record HTTP-only as accepted for the private LAN.
2. Add logrotate configs for `/var/log/ocrdocs-auto-update.log` and
   `/var/log/ocrdocs-watchdog.log` (daily, compress, keep e.g. 14, mode 0640 root).
3. Add a small aggregate status summary (e.g., `/var/lib/ocrdocs-updater/status.json`
   written by updater/watchdog) containing build commit, last update time, health
   summary, backup count/size, and watchdog severity; no PHI and no IDs.
4. Keep release/backup retention bounded (currently 3 releases, 3 updater DB
   backups, 7 watchdog backups) and monitor disk headroom.

### Phase 7 — Validation and acceptance tests

1. **No-op deploy:** push an approved harmless docs-only commit to the chosen
   source; confirm timer/path trigger picks it up, builds in `nobody`, backs up DB,
   switches symlink, restart succeeds, `build_commit` and `/` HTTP 200 match, worker
   remains/drains correctly, and previous release pointer updates.
2. **Failure rollback:** in an isolated test setup (or a temporary non-main test
   ref/config copy), inject a failing build/health response and confirm the old
   release stays/returns live, the DB is untouched, and the failure is logged.
3. **Bad-data gate:** with a test health fixture showing `data.status=degraded`,
   missing originals, or worker not live, confirm promotion is refused and previous
   release remains serving.
4. **Watchdog test:** stop worker in a maintenance window and verify watchdog
   restart; confirm status JSON `severity=ok`, daily backup integrity, and timer
   tick.
5. **Soak:** run at least 3 consecutive timer cycles (and 15+ minutes of watchdog
   cycles) with no errors; confirm `/api/health` `status=ok`, `data.status=ok`,
   `warnings=[]`, missing originals 0, worker live, queue/DB counts consistent, and
   current release == source `main` HEAD.
6. **Acceptance:** do not call the goal met until Phases 1–5 are live and all
   validation checks pass; Phase 6 items are clean-up but should be completed for a
   maintainable ongoing service.

## 4. Concrete files/units to change

| Target | Change |
|---|---|
| `scripts/ocrdocs-auto-update.sh` | strict JSON health validator; install watchdog script before unit verify; refresh/enable watchdog timer; optional path/hook trigger; log rotation/status summary; aggregate-only logs |
| `scripts/install_ocrdocs_auto_update.sh` | align installed defaults, watchdog install/verify ordering, timer enable behavior, current repo URL |
| `deploy/ocrdocs-update.timer` | reduce interval to 2–3 min (or chosen target); keep persistent + unit binding |
| `deploy/ocrdocs-watchdog.service` / `.timer` | valid `Documentation=` (or remove); ensure ExecStart exists before verify; verify enablement |
| new path/post-receive trigger (if chosen) | watch bare repo `refs/heads/main` or least-privilege post-receive hook to start update asynchronously |
| `scripts/ocrdocs-watchdog.sh` | already exists; install as `/usr/local/sbin/ocrdocs-watchdog`; keep aggregate-only status/logs |
| `scripts/publish_live.ps1` / git hook (fallback source) | auto fast-forward push of approved `main` to `gx10:/home/nick/ocrdocs-push.git` with gates, lock, and status log |
| `tests/deployment/autoUpdateContract.test.mjs` + new tests | cover timer interval, path/hook, strict health cases, watchdog install ordering, rollback behavior |
| `/etc/systemd/system/ocrdocs-mdns-alias.service` | remove or update stale IP unit; rely on dynamic `gx10-mdns-aliases.service` |
| `/etc/logrotate.d/ocrdocs` (new) | rotate updater/watchdog logs |
| `docs/GX10_AUTO_UPDATE.md`, `docs/OCR_LOCAL_RESILIENCE.md` | update to current observed status, source channel decision, health gate, watchdog install, endpoint contract |

## 5. Recommended execution order

1. Phase 0 baseline (read-only + backup check).
2. Phase 4 data-quality review (clears the current `data.status=degraded` warning).
3. Phase 3 strict health gate + tests; deploy through existing updater.
4. Phase 5 watchdog fix/install; verify status and backup.
5. Phase 1 source sync decision (GitHub write access recommended; on-host bare repo
   auto-push fallback) and publish current `main` (`7b34c75` or newer).
6. Phase 2 latency reduction (timer 2–3 min + push trigger).
7. Phase 6/7 logging, endpoint decision, validation soak.

## 6. Current one-line status

- **Running:** app, worker, DB, Medicare, mDNS HTTP ingress, and 15-minute atomic
  updater from `/home/nick/ocrdocs-push.git` are functioning; live build is
  `adac2b8`.
- **Not yet perfect/continuous:** health data warning (`145 invalid critical
  fields`), watchdog disabled/missing, updater health gate too shallow, local
  `main` ahead of bare repo by 2 commits, no automatic dev-to-live sync, 15-minute
  polling with no push trigger, stale mDNS legacy unit, no log rotation.
