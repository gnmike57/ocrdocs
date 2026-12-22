# GX10 95+ reliability, verification and reproducibility epic plan

Status: **PROPOSED — planning only, not executed.** No repository, host, service,
database, or scheduled-task changes have been made by this document.

Revised: 2026-12-23 after line-for-line review and a live GX10 end-to-end
investigation (read-only probes; see Appendix A). This revision supersedes the
2026-12-22 draft. Two claims in the draft were wrong and are corrected here:
the GX10 copy of Jingwei **is** a git checkout (of `/srv/git/jingwei.git`), and
Jingwei is **currently degraded** (`llm_degraded`), not healthy.

Scope: the **whole GX10 host** — OCRdocs / `ocr.local` (Windows auto-publisher +
GX10 updater), Jingwei / `hack.local`, host configuration (systemd, Caddy,
mDNS/DNS, logrotate), backups/restores, CI/release gates, and whole-host
inventory/boot verification. Tier A fixes the five requested outcomes; Tier B
(T11–T12) closes whole-host gaps (inventory, boot drill, off-host backups).

Non-negotiables:

- No real patient names, DOBs, Medicare numbers, filenames, document IDs, field
  values, or PHI in code, tests, docs, output, logs, reports, or commits.
- Do not weaken, skip, or delete existing tests to obtain green. The parity
  gate stays strict; the `torch` dependency is removed at its source instead.
- Do not modify these pre-existing dirty files in `ocrdocs`:
  `.junie/skills/ocr-pipeline-upgrade/SKILL.md`, `STATE.md`,
  `docs/CODE_REVIEW_FINDINGS.md`, `docs/PROJECT_PLAN.md`, `plan.md`,
  `scripts/gx10-flak3dd.ps1`, `scripts/gx10-ssh.ps1`. Re-check `git status`
  before execution; the protected list is whatever is dirty at freeze time.
- Do not touch the untracked `tools/campaign/council_hinoki.py` in `MERGED`.
- Keep operator decisions already in force: local bare-repo auto-push channel,
  3-minute timer + path trigger, LAN/Tailscale HTTP-only contract, minimal
  systemd restart for OCRdocs (no polling watchdog installed), Jingwei
  always-on via native systemd + in-process Autonomy Supervisor (no external
  polling watchdog). The off-host monitor (T3) and host-metrics reader (T11)
  only observe and alert; they never restart or repair anything.
- Anchors below are planning-time `file:line`. At execution, re-anchor by
  symbol/string after any drift; line numbers after T1/T6 edits will shift.
- Planning-only document: execution begins after operator approval, and two
  decisions block specific tickets (D9 Jingwei source-of-truth, D10 reboot
  window). Everything else is execution-ready.

## Definition of done (95+ exit criteria)

| # | Outcome | Hard acceptance evidence |
|---|---|---|
| 1 | Publisher gate split and fast | `publish_live.ps1` runs no `build`; 5 consecutive timed push runs (new commit ahead) recorded in `status.json` with per-gate `durationMs`; hard gate p95 < 60 s, target p95 <= 25 s; host updater remains authoritative for `ci`/`lint`/`build`/health/rollback. |
| 2 | External black-box monitor | Off-host task `GX10BlackBoxMonitor` polls `ocr.local` + `hack.local` health and commit freshness; controlled failure (closed local URL + temp state) produces an alert entry + mock-webhook POST; controlled recovery produces a recovery entry; monitor takes no restart/repair action and stores only allowlisted fields (no LLM `detail`, no webhook URL). |
| 3 | Browser and Jingwei gates | `criticalFieldsReview` Playwright test drives real UI/API/SQLite/audit flow and runs blocking in CI on pinned Playwright 1.62.1 (GX10-proven); Jingwei `go vet` + `go test -p 1 -count=1 ./...` run in push/PR CI against a disposable Postgres; release smoke asserts `/api/health/autonomy` (db/http/disk always; llm only with `REQUIRE_LLM=1`). |
| 4 | Restore drill and parity fix | Real newest-valid updater SQLite backup copied to temp scratch, isolated server booted with explicit temp env, worker-presence poll performed, strict health gate exits 0, live services/health unchanged before/after, aggregate-only report; `npm test` green with no `torch` importable by the parity path. |
| 5 | Host config as code | `repo.conf`, logrotate, mDNS drop-in/cleanup and Jingwei units/Caddy templated in repos; reconciler `--check` exits 0 after `--apply`; second `--apply` reports 0 changes; `logrotate -d` passes; stale hardcoded user mDNS units archived (bus-aware). |
| 6 | Whole-host proof | Inventory (T11) committed with dependency/RTO table; off-host backup copies verified by SHA-256 with staleness alert (T12); reboot drill (operator-gated, D10) returns all critical units/endpoints green, or is explicitly deferred with residual risk recorded — never silently claimed done. |
| 7 | Regression safety | Full gate vs frozen baseline: zero previously-passing tests newly failing/skipping; parity failure 1→0 is the one expected improvement; after close-out, >=3 refinement passes per epic-plan stop rule. |

## Evidence Ledger (Gate 0, re-verified 2026-12-23)

| E-ID | Claim | Source | Verified how | Confidence |
|---|---|---|---|---|
| E1 | Publisher runs lint/build/test:deployment/focused pytest in a clean worktree; host updater separately runs `npm ci`, lint, build. Lint/build duplicated. | `scripts/publish_live.ps1:190-194`; `scripts/ocrdocs-auto-update.sh:491-497` | Read source | high |
| E2 | 2026-12-22 10:41 run timing: publisher gates finished ~10:41:24 (push 10:41:25); GX10 updater deploy 10:41:33→10:41:49 (16 s). Prior review recorded >1 min publisher runs under load. | Publisher gate-log mtimes/`publish.log`; host journal | Read metadata + journal | high |
| E3 | `test:deployment` runs only suiteContract+autoUpdateContract (3 tests). `publishLiveContract.test.mjs` exists but is not wired into any npm script. | `package.json:18,23` | Read source | high |
| E4 | No browser E2E for `CriticalFieldsReviewPanel`. `criticalFieldsReviewUi.test.mjs` is SSR-only; `reviewFlow.test.mjs` tests document review. Panel: `src/components/CriticalFieldsReviewPanel.tsx:33-249`; trigger: `src/App.tsx:128-137,174-178`; count source: `server.ts:959-973`. | Read source + tests | high |
| E5 | Browser tests skip without Playwright/Chrome (`reviewFlow.test.mjs:69-73,120-125` uses `channel:'chrome'`); CI installs no browser and runs no `test:browser`. GX10 has **no** `google-chrome`; it has snap Chromium 158 and Playwright caches (E15). | Read source; SSH `command -v` | high |
| E6 | `/api/health/autonomy` is public (`MERGED/server/auth.go:420-424`, routes `MERGED/server/server.go:861-863`). Live 2026-12-23: `state=degraded`, `faults=[llm_degraded]`, profile `thehive-deepseek-1214 unusable`, db/http/disk ok. **Draft's "healthy" claim was stale.** | Live HTTP probe 2026-12-23 | high |
| E7 | Jingwei has only a tag/manual release workflow; no push/PR CI; release smoke (version/UI/selfcheck) does not assert autonomy; no `go test`/`go vet` step. Selfcheck missing-container case is a SKIP, not FAIL (`tools/e2e/selfcheck.sh:118-128`), so it is CI-safe with a renamed container. | `MERGED/.github/workflows/release.yml:205-229`; read selfcheck | high |
| E8 | Parity path imports the full engine: `scripts/parity_dump.py:10` → `ocr_spark_engine` top-level `cv2`/`torch`/`pandas`/`duckdb` (`:30-41`). `extract_australian_banking_fields` (`:867-1048`) plus patterns/validators (`:187-438`) are stdlib-only except the `_nlp` block (`:918-931`); parity dump never calls `init_worker`, so `_nlp` is always `None` on that path. | Read source + baseline failure | high |
| E9 | Updater backup uses SQLite backup API + `integrity_check`, writes the file directly (no tmp+rename), rotates to 3 `app-*.db` (727,896,064 B each on 2026-12-22) and can orphan `-wal`/`-shm` sidecars of rotated backups. No restore drill exists. | `scripts/ocrdocs-auto-update.sh:161-195`; host listing | high |
| E10 | Installer does not create `ocrdocs-update.service.d/repo.conf` (host file is manual, canonical comment present). Logrotate is an installer heredoc (`scripts/install_ocrdocs_auto_update.sh:117-129`) matching the live file including `su root root`. Legacy system unit `ocrdocs-mdns-alias.service` is **already absent**; stale hardcoded **user** units remain on disk (`/home/nick/.config/systemd/user/{abliterated,tars}-mdns.service`, `192.168.4.103`, inactive). mDNS drop-in and aliases live only on host (`/etc/systemd/system/gx10-mdns-aliases.service.d/restart.conf`, `/etc/gx10/mdns-aliases.conf`). | Read repo; SSH host files | high |
| E11 | Live baseline 2026-12-23: OCR build `dcdda574629b88865e0edb8f75985793a9642f11` (= local HEAD = bare head), health `status/data ok`, warnings `[]`, `resilience.workerPresent=true`. Jingwei `2.2.7`, autonomy **degraded/llm** (E6). Both names resolve to `192.168.1.229`; all Tier-A units active/enabled. **Draft's `efe9196` baseline is superseded.** | Live HTTP + `avahi-resolve` + `systemctl` | high |
| E12 | **Corrected:** GX10 `/home/nick/projects/MERGED` **is** a git checkout (branch `main` @ `bcd36c17`, origin `/srv/git/jingwei.git`, plus 4 feature branches; pre-git snapshot at `/home/nick/projects/MERGED.pre-git-20261222-200250`). Windows `MERGED` @ `aa8a4e7e` **does not contain** `bcd36c17` (`git cat-file` fails) — a three-way divergence (Windows / GX10 bare / GitHub v2.2.7) that the draft missed. Host Jingwei units/Caddy exist only on host; `MERGED/deploy` has backup/compose/env only. Backup validates size+`PGDMP` header only (`MERGED/deploy/backup.sh:52-63`). | SSH git; local `git cat-file`; `MERGED/deploy` listing | high |
| E13 | Health shapes: OCR `status/build_commit/timestamp/data.*` (`server.ts:587-603`); `timestamp` is generated per request (`:593`) — **useless as a freshness signal**. Real freshness = `build_commit` vs bare/local heads + committer ages. Jingwei autonomy `checks.*.at` are real probe times (`MERGED/server/autonomy.go`). OCR `dgx_worker.available` is only “token configured” (`server.ts:588,597`); `ocr_worker` is hardcoded live (`:596`). | Read source + live probes | high |
| E14 | Drill-critical server mechanics (all verified in source): `PORT=0` is rejected (`server/config/env.ts:62-75`); production requires `JWT_SECRET` ≥16 (`:106-118`); `BUILD_COMMIT` reads env `OCRDOCS_BUILD_COMMIT` else `$cwd/.ocrdocs-release` else `development` (`server.ts:456-466`); Medicare path resolves against cwd (`server/services/medicareService.ts:308-309`); `dotenv.config()` (server.ts:14) only fills unset vars, so a release **cwd with a live `.env` symlink can inject live `DATABASE_PATH`** if the drill forgets to set it; strict gate requires `resilience.workerPresent` (`scripts/ocrdocs_health_gate.py:129-136`), which is false until a worker polls `GET /api/jobs/claim` (`server.ts:2202-2215`, director `server/services/ocrFallbackDirector.ts:256-264`) — claim requires `Authorization: Bearer <DGX_WORKER_TOKEN>` (`server.ts:379-392`) and **dequeues a real job if one is queued** (`:2229-2242`). | Read source | high |
| E15 | GX10 browser reality: Playwright 1.62.1 (joefortune install) launches OK as `nick` using existing cache `chromium-1234` (Chrome 151.0.7922.34, `PLAYWRIGHT_BROWSERS_PATH=/home/nick/.cache/ms-playwright`). Playwright 1.65.0 expects `chromium_headless_shell-1254` (absent); 1.64.1 (release.yml pin) expects revision 1248 (absent); 1.66.1 expects 1260. Revision map verified via `playwright-core@<v>/browsers.json`. OCR release `node_modules` is root-owned read-only (no `.cache` writable) and contains no Playwright; existing test temp dirs under `node_modules/.cache` therefore **cannot run inside the live release dir** on GX10. ESM `import('playwright')` ignores `NODE_PATH` (unlike MERGED CJS tools). | SSH launch probes as nick; registry `browsers.json` | high |
| E16 | Jingwei Go tests: `TestMain` in `db`/`server` pins isolated schemas + advisory locks; server suite lock `7337741002` (`MERGED/server/testmain_test.go:24-…). Without `JINGWEI_PG_DSN`, DB-backed tests skip. Full-suite parallelism corrupts shared test tables (project CHANGELOG) → `-p 1` required. Default (non-`embedui`) build uses `webui_stub.go`, so `go test` needs no frontend dist. | Read testmain/stub; CHANGELOG | high |
| E17 | GX10 whole-host surface (sampled 2026-12-23): 71 running system services; user bus for nick exists (`/run/user/1001`); 16 Docker containers incl. `jingwei-postgres-1` (healthy), `reartex-*`, `pf-*` (one unhealthy: `pf-sniper`), `stonk-*`; many LAN listeners (22, 3000, 4001, 7001, 8200, 8765, …). No complete inventory exists. | SSH `systemctl`/`docker ps`/`ss` samples | high |

## Decision records (incl. blockers)

- **D1 — Publisher/host split (revised).** Publisher keeps fast pre-push
  safety: fast-forward check, clean detached worktree, `tsc` lint, expanded
  `test:deployment` (incl. publisher contract), focused stdlib pytest, push —
  but **not** `npm run build` (vite+esbuild was ~14 s of the warm 10:41 run and
  is fully duplicated by the updater). GX10 updater owns `ci`, lint, build,
  SQLite backup, strict health gate, rollback. If the 5-run p95 still exceeds
  60 s with lint retained, drop publisher lint too (recorded fallback; host
  remains authoritative). Consequence: a type-valid but build-broken commit
  may advance bare `main`, but the updater fetches only newest `main`
  (depth-1), never switches, writes `last-failure.json` (T2), and the monitor
  alerts on deploy lag after grace (T3).
- **D2 — Monitor off-host, observe-only.** Windows scheduled task
  `GX10BlackBoxMonitor` (every 2 min). Never restarts/heals. Alert sinks:
  local allowlisted log/state (always), Event Log (source pre-created by the
  elevated `-InstallTask`), optional webhook from user-private config.
- **A1 — Webhook untracked until operator sets it.** Default sink is local +
  Event Log; status reports `webhookConfigured: true/false` only (never the
  URL). Falsification: mock-webhook SelfTest must pass in T3 gate.
- **D3 — Restore drill isolation (revised, safety-critical).** Drill runs with
  **cwd = empty temp dir**, absolute entrypoint `dist/server.cjs`, and every
  dangerous path variable set explicitly *before* spawn (E14). Secrets
  (`JWT_SECRET`, `DGX_WORKER_TOKEN`) are copied in-memory by the root drill
  from the live `.env` into the child env only — never printed, logged,
  reported, or written to disk. Worker presence is produced by real
  `GET /api/jobs/claim` polls against the **temp copy only** (may claim/reclaim
  jobs in the copy; discarded with it). Drill selects the newest **valid**
  backup, not merely newest.
- **D4 — Parity fix at source.** Extract stdlib extractor to
  `scripts/au_field_extractor.py`; engine re-exports + thin wrapper passing
  `_nlp`. Parity test file must be byte-unchanged (diff-check in gate).
- **D5 — Host config as code.** Templates in `ocrdocs/deploy/gx10/` (OCRdocs)
  and `MERGED/deploy/gx10/` (Jingwei). Reconcilers: `--check` default (safe,
  non-zero on drift), `--apply` idempotent, additive-only for shared files
  (mDNS aliases, `/etc/hosts`). Updater `refresh_control_plane` deliberately
  does **not** apply these drop-ins; installer/reconciler runs are the path.
- **D6 — Playwright pinned to 1.62.1 (revised from draft's 1.66.1).** 1.62.1 is
  the version whose browser (rev 1234) already exists and launches on GX10
  (E15). CI downloads the same revision. Upgrading later requires
  `npx playwright install chromium` on GX10 as `nick` first. Browser tests
  hard-fail under `CI=true` when Playwright/browser is missing; local skip
  preserved for non-CI.
- **D7 — Jingwei CI scope (revised).** Push/PR CI = `go vet` + disposable-
  Postgres `go test -p 1 -count=1 ./...` only. Docker smoke stays
  release-only (already exists) but delegates to the reusable script (T5).
  No duplicate docker job in CI.
- **D8 — No hidden test weakening.** Added tests increase counts; ledger
  compares by test-name set. Python full suite stays advisory
  (`continue-on-error`) until a deps-complete job exists; the blocking Python
  gate is the focused set (publisher files + extractor + drill tests).
- **D9 — BLOCKER: Jingwei source-of-truth (new).** Windows `MERGED`
  (`aa8a4e7e`) lacks GX10/bare `bcd36c17` (E12). Before T5/T9 execution the
  operator must choose: (a) fetch GX10 bare into Windows and merge forward, or
  (b) declare GX10 bare canonical and re-clone Windows from it, or (c) keep
  separate and only template host units. Until decided, T5 CI gates the
  Windows repo only and T9 templates are copied from live host files — no code
  sync/overwrite in either direction.
- **D10 — BLOCKER for T11 boot drill only: reboot window.** A controlled
  reboot requires an operator-chosen window with worker drain. If deferred,
  T11 closes with inventory + residual risk recorded; the reboot is never
  claimed done.
- **D11 — Off-host backup location (T12).** Windows
  `%USERPROFILE%\.gx10-backups\` (user-only ACL), newest-valid copies only,
  SHA-256 verified, keep 7 per service. Monitor alerts when the local copy
  manifest is >36 h stale.

## Findings (draft defects found in review → fixed in tickets)

| F-ID | Finding (severity) | Fix |
|---|---|---|
| F1 | Stale baseline (`efe9196`, “Jingwei healthy”) — **high**: execution would verify against the wrong commits/state. Live is `dcdda57` + Jingwei degraded-llm (E6/E11). | Re-baselined; T10 freezes fresh baseline at execution. |
| F2 | Drill as drafted could open the **live DB** via dotenv-from-release-cwd (E14) and could never pass the gate (no worker poll → `workerPresent=false`) — **critical**. | D3/T7 rewritten: temp cwd, explicit env, claim polls, valid-backup selection, `PORT≠0`. |
| F3 | Monitor “freshness” via server `timestamp` is tautological (E13) and gate `expected-commit` used the payload’s own commit — **high**. | T3: commit-equality + committer-age freshness; two-phase gate expected-commit. |
| F4 | Playwright 1.66.1 pin mismatches every GX10 browser cache; `channel:'chrome'` fails on GX10; test temp dirs unwritable in read-only release; ESM ignores `NODE_PATH` — **high**. | D6/T4: pin 1.62.1, shared harness, env module/executable overrides, tmpdir temps, GX10 procedure. |
| F5 | Jingwei “host copy is not git” false; three-way divergence unaddressed — **high**. | E12 corrected; D9 blocker; T5/T9 fenced until decided. |
| F6 | Jingwei CI duplicated docker smoke; live-smoke LLM requirement would fail today (degraded profile) — **medium**. | D7/T5: CI = go tests only; tiered smoke (`REQUIRE_LLM` opt-in). |
| F7 | Whole-host gaps: no inventory, no boot proof, same-disk backups only, unhealthy container `pf-sniper` unowned in plan — **medium** for 95+ claim. | T11 inventory+boot drill, T12 off-host copies. |
| F8 | Vague gates in draft (“maybe”, “or”, YAML parse hand-wave, `<record>` placeholders) — **medium**. | All gates now name exact commands/files/verdict rules; placeholders replaced by fill-at-execution instructions with criteria. |
| F9 | Publisher kept full lint+build duplication unresolved by measurement — **medium**. | D1: build removed, lint kept, 5-run p95 measured with recorded fallback. |
| F10 | Monitor EventLog source creation needs elevation; webhook secret handling unspecified; PowerShell python resolution unspecified — **medium**. | T3 specifies elevated install step, bool-only status, python resolver chain, fail-closed. |
| F11 | mDNS reconciler unspecified for user-bus access and `/etc/hosts` multi-alias lines — **medium**. | T8 specifies `/run/user/<uid>` bus, additive upsert parsing, archive-not-delete. |

## Surface map (planning-time anchors)

OCRdocs: `package.json:18-27` (tests) · `scripts/publish_live.ps1:77-95,190-194`
(gates/push) · `scripts/ocrdocs-auto-update.sh:65-76,161-195,428-447,460-548`
(log/fail/backup/trap/flow) · `scripts/install_ocrdocs_auto_update.sh:77-189`
(host install) · `.github/workflows/ci.yml:8-34` · `tests/browser/reviewFlow.test.mjs:34-125`
(harness) · `scripts/ocr_spark_engine.py:29-41,187-438,867-1048` ·
`scripts/parity_dump.py:1-11` · `server.ts:456-466,587-603,2202-2242` ·
`server/config/env.ts:62-118` · `docs/GX10_AUTO_UPDATE.md:173-225` ·
new: `scripts/gx10_blackbox_monitor.ps1`, `scripts/ocrdocs_restore_drill.py`,
`scripts/au_field_extractor.py`, `scripts/gx10_reconcile_host.sh`,
`scripts/gx10_inventory.py`, `deploy/gx10/*`, `tests/browser/browserHarness.mjs`,
`tests/browser/criticalFieldsReview.test.mjs`,
`tests/deployment/{blackboxMonitorContract,hostConfigContract}.test.mjs`.

MERGED/Jingwei: `.github/workflows/release.yml:158-243` (smoke) ·
`tools/e2e/selfcheck.sh` (CI-safe) · `server/testmain_test.go` (locks) ·
`deploy/backup.sh:48-74` · new: `.github/workflows/ci.yml`,
`tools/e2e/jingwei-smoke.sh`, `deploy/gx10/{jingwei.service,jingwei-backup.service,jingwei-backup.timer,caddy.service.d/restart.conf,jingwei.caddy,install.sh,README.md}`.

## Tickets

### T1 — Publisher: remove build, time every gate, rotate log, wire publisher contract

**Spec.** Remove only the `build` gate from `publish_live.ps1` (D1); keep lint,
`test:deployment`, focused pytest. Drop the `node_modules`/Junction requirement
only if remaining gates provably need no deps — `test:deployment` needs
`esbuild`? No: deployment contracts are fs/string tests + PowerShell parse
(blueprint: `suiteContract` reads package.json; `autoUpdateContract` reads
files; `publishLiveContract` spawns powershell). **Therefore keep the junction**
(cheap, already working) — removing it is needless churn; record that choice.
Add stopwatch `durationMs` per gate + total, `startedAt/completedAt` in
`status.json`, rotate `publish.log` at 1 MB (one `.1` backup). Wire
`publishLiveContract.test.mjs` into `test:deployment`.

**Edits.**
1. `package.json:23` — `test:deployment` adds `tests/deployment/publishLiveContract.test.mjs`.
2. `scripts/publish_live.ps1:1-23` header — contract-only pre-push gates; build owned by GX10 updater; p95 target stated.
3. `scripts/publish_live.ps1:48-54` — before append, if `$LogFile` length > 1 MB `Move-Item -Force` to `publish.log.1`.
4. `scripts/publish_live.ps1:77-95` — `Invoke-Gate` measures `[Diagnostics.Stopwatch]`, returns `@{name; exitCode; durationMs}`.
5. `scripts/publish_live.ps1:122-131` — status gains `startedAt`, `completedAt=$null`, `durationMs=$null`.
6. `scripts/publish_live.ps1:190-191` — delete the `build` gate line only (keep lint line 190, junction line 188).
7. `scripts/publish_live.ps1:210-242` — set `completedAt`+total `durationMs` before **every** status write incl. already-current/dry-run/failure paths.
8. `tests/deployment/publishLiveContract.test.mjs:17-38` — assert no `run', 'build'`, still has lint/deployment/pytest/fast-forward guards, `durationMs`, log rotation; assert package.json wires this test into `test:deployment`.

**Checklist.** ☐1 deployment script ☐2 header ☐3 rotation ☐4 gate timing ☐5 status fields ☐6 build gate removed (lint kept) ☐7 all exits timed ☐8 contract updated

**Gate.** RED first (new contract fails on current script). GREEN: `npm run lint`, `npm run build`, `npm run test:deployment`, focused pytest; then 5 timed runs each with a fresh ahead-of-remote commit on a scratch branch rebased to main (or 5 real commits if available): record `status.json` durations; hard p95 < 60 s (target ≤25 s); if p95 ≥60 s, apply D1 fallback (drop publisher lint) as a recorded sub-edit and re-measure. Verify next scheduled run pushes and live `build_commit` matches. R1.

### T2 — Updater failure ledger + backup rotation sidecar hygiene

**Spec.** Write root-owned `0600` `${STATE_ROOT}/last-failure.json` (atomic tmp+mv via python3) on any non-zero exit: fixed keys `at, runStartedAt, commit, stage, exitCode`; fixed stage labels only (`preflight, fetch, build, backup, switch, health, worker, control-plane`); never raw stderr/PHI. Remove on success (both exit paths). Also write `${STATE_ROOT}/current-run.json` `{pid, startedAt, stage}` updated per stage so a stale ledger from a killed run is distinguishable. Rotation: when deleting a rotated `app-*.db`, also delete its `-wal`/`-shm`.

**Edits.**
1. `scripts/ocrdocs-auto-update.sh:65-76` — `set_stage()` (updates `CURRENT_STAGE` + `current-run.json` atomically, best-effort) and `write_failure()` (python3 JSON, fixed keys, `chmod 0600` via tmp file mode).
2. `:428-447` — init `CURRENT_STAGE=preflight`, `RUN_STARTED_AT`; trap `on_exit`: non-zero → `write_failure`; zero → `rm -f last-failure.json current-run.json`.
3. `:460-548` — `set_stage` before fetch/build/backup/switch/health/worker/control-plane; success paths remove ledger (trap also covers).
4. `:190-193` — sidecar cleanup for rotated backups.
5. `tests/deployment/autoUpdateContract.test.mjs:13-46` — assert ledger/stage/sidecar markers; assert no secret/PHI patterns added.

**Checklist.** ☐1 helpers ☐2 trap ☐3 stages ☐4 sidecars ☐5 contract

**Gate.** `bash -n` (GX10), `npm run test:deployment`. Live: force one failing update only via a scratch bare commit with a deliberate syntax break on a **non-main test ref is not picked up** — instead use a temporary `OCRDOCS_UPDATE_REPO` override env on a manual `systemctl start` with a broken scratch bare repo; verify `last-failure.json` fixed-shape, then a normal run removes it; live health/gate unchanged throughout. R1.

### T3 — Off-host black-box monitor (`GX10BlackBoxMonitor`)

**Spec.** New `scripts/gx10_blackbox_monitor.ps1` (workstation). Per run:
- **OCR**: GET `http://ocr.local/api/health` (8 s timeout). Validate shape; run existing `scripts/ocrdocs_health_gate.py` via python resolver (`python` → `py -3` → `python3`; none found = alert `monitor_python_missing`, never OK). Expected-commit logic: fetch bare head (`git ls-remote gx10:/home/nick/ocrdocs-push.git refs/heads/main`, 15 s) and local `main`. If live `build_commit` == bare head → gate with `--expected-commit <bare>` (deploy mode). If live != bare and bare age ≤ `DeployGraceSeconds=900` → gate with expected=live commit (data validation only) + record `deploy_pending`. If live != bare past grace → alert `ocr_deploy_lag`. If local `main` != bare and local commit age > `PublisherGraceSeconds=180` → alert `ocr_publisher_lag`. Commit ages from `git log -1 --format=%cI` after `git fetch <remote> main` (FETCH_HEAD only); if object unavailable, use state `bareHeadFirstSeenAt` as age lower bound. **No server-`timestamp` freshness check** (E13).
- **Jingwei**: GET `/api/health` (`ok`, `service`, non-empty `version`); GET `/api/health/autonomy`: `enabled`, `state`, `faults[]`, allowlisted check extraction only (`db/http/disk` ok + `at` age ≤90 s; `llm` ok recorded separately — degraded llm alerts as `jingwei_llm_degraded` after threshold, which is correct today per E6). Store **only** `{state, faults, checks:{k:{ok,ageSeconds}}, version}` — never `detail` strings.
- **Off-host backups** (with T12): if `%USERPROFILE%\.gx10-backups\manifest.json` exists, alert `backup_copy_stale` when newest copy >36 h; absent manifest before T12 lands = `pending`, not failure.
- Debounce: `FailThreshold=2` consecutive failures → alert; re-alert ≤ every 6 h; 2 consecutive OK → recovery entry. State in temp+move atomic JSON; corrupt state → reset + `state_reset` log.
- Sinks: append allowlisted line to `alerts.log`; `status.json` (bool-only `webhookConfigured`); Event Log source `GX10HealthMonitor` if creatable/exists (install step creates it elevated; denied → one `eventlog_unavailable` line/day, continue); webhook POST (8 s) only if `webhookUrl` in untracked `%LOCALAPPDATA%\GX10HealthMonitor\config.json` (script restricts ACL to current user on first sight) or `-WebhookUrl` (SelfTest/mock only). Never log URL/host/response body.
- Modes: `-Once` (default), `-DryRun`, `-SelfTest` (synthetic payloads, closed-port failure, recovery, mock webhook listener on loopback, python-missing simulation via `-PythonPath ''`), `-InstallTask`/`-RemoveTask` using `Register-ScheduledTask` (2-min repetition trigger, `StartWhenAvailable`, `MultipleInstances IgnoreNew`, 5-min limit, batteries allowed) — **not** `schtasks`.

**Edits.** 1 new monitor script · 2 `package.json:23` add `tests/deployment/blackboxMonitorContract.test.mjs` · 3 new contract test (allowlist/no-restart assertions + PS parse + SelfTest run when powershell present) · 4 new `docs/GX10_BLACKBOX_MONITOR.md` · 5 `docs/GX10_AUTO_UPDATE.md:205-225` observability link.

**Checklist.** ☐1 script ☐2 wire contract ☐3 contract+SelfTest ☐4 runbook ☐5 docs link

**Gate.** `npm run test:deployment`; SelfTest passes (failure+recovery+mock webhook in temp state); live `-Once` against current GX10 truthfully reports OCR ok and Jingwei `llm_degraded` pending/alerting per threshold (record actual output — do not require “healthy”); simulated closed-OCR run (`-OcrHealthUrl http://127.0.0.1:9/api/health -StateDir <tmp> -FailThreshold 1`) writes alert; install task elevated once (EventLog source), verify Ready/`LastTaskResult 0` after ≥2 runs. R2.

### T4 — Browser E2E: shared harness + critical-fields panel + blocking CI

**Spec.** Pin Playwright **1.62.1** (D6). New shared `tests/browser/browserHarness.mjs`: `loadChromium()` (precedence: `OCRDOCS_PLAYWRIGHT_MODULE` via `createRequire` → `import('playwright')`; launch: bundled default → `OCRDOCS_CHROMIUM_PATH` executablePath → `channel:'chrome'`; `CI=true` missing = throw, else caller skips), `mkdtemp` under `OCRDOCS_TEST_TMPDIR||os.tmpdir()`, `buildTextPdf` (from reviewFlow), `startAppServer()` (esbuild bundle + dist static mount, from reviewFlow harness). Refactor `reviewFlow.test.mjs` to use it (behavior unchanged). New `criticalFieldsReview.test.mjs`: synthetic upload (pattern from `tests/criticalFieldsReview.test.mjs`) → direct-Db insert `invalid` audit row → real UI: reload, click `"<n> critical values need review"` button, dialog shows synthetic field/reason, Edit→Save valid value (assert DB `corrected_value` set, `field_value` preserved, UI remaining drops), second item **Clear** (`correctedValue:''`) → run real `scripts/audit_critical_fields.py --apply --backup <tmp>` → `/api/documents/count` `criticalInvalid==0` → reload page (button gone) → zero pageerrors/failed requests. No synthetic value in any committed fixture beyond obviously-fake test strings (existing tests already use `062-000`/`083-004` style).
CI (`.github/workflows/ci.yml`): node job gains `setup-python@v5` (parity spawn needs `python`), Playwright Chromium install, and steps `npm run test:deployment`, `npm run test:browser` (blocking). Python job splits: **blocking** focused job (ruff + focused pytest incl. new extractor/drill tests) and **advisory** full-suite job (`continue-on-error: true`, D8). `test:browser` lists files explicitly (no glob): suiteContract + reviewFlow + criticalFieldsReview.

**Edits.** 1 `package.json:22` explicit browser list · 2 `package.json` devDep `playwright@1.62.1` + lock refresh · 3 new `browserHarness.mjs` · 4 refactor `reviewFlow.test.mjs` imports/launch (remove `channel:'chrome'` primary) · 5 new `criticalFieldsReview.test.mjs` · 6 `suiteContract.test.mjs` asserts new test included + no skip-suppression (`||`, `2>nul`) · 7 `.github/workflows/ci.yml` python/playwright/gates split · 8 `docs/CRITICAL_FIELDS_REVIEW.md` E2E paragraph.

**Checklist.** ☐1 script ☐2 pin+lock ☐3 harness ☐4 reviewFlow refactor ☐5 panel E2E ☐6 contract ☐7 CI ☐8 docs

**Gate.** RED: new test fails on current harness/CI config. GREEN: `npm run build`, `npm run test:browser` (real Chromium, both long tests pass — record durations), `npm test`, `npm run test:deployment`, `npm run lint`. YAML validated by exact venv command (PowerShell: create `%TEMP%\yamlcheck-<guid>` venv, `pip install -q pyyaml`, `python -c "import yaml,sys; [yaml.safe_load(open(p)) for p in sys.argv[1:]]; print('YAML_OK')" .github/workflows/ci.yml`, delete venv). **GX10 manual E2E procedure** (Appendix A): writable `git archive` copy as `nick`, `node_modules` symlink to release deps, `OCRDOCS_PLAYWRIGHT_MODULE=/home/nick/joefortune/automation-engine/node_modules/playwright`, `PLAYWRIGHT_BROWSERS_PATH=/home/nick/.cache/ms-playwright`, `OCRDOCS_TEST_TMPDIR=/tmp`; run only `criticalFieldsReview.test.mjs`; expect pass (record; if GX10 run blocked, record blocker — CI/Windows pass remains the blocking gate). R3.

### T5 — Jingwei CI + reusable smoke (fenced by D9)

**Spec.** New `MERGED/.github/workflows/ci.yml` (push/PR): `go vet ./...`; `go test -p 1 -count=1 ./...` with Postgres 16 service, `JINGWEI_PG_DSN=postgres://jingwei:jingwei-ci-test@127.0.0.1:5432/jingwei?sslmode=disable` (TestMain creates isolated schemas, E16). No docker job (D7). New `tools/e2e/jingwei-smoke.sh`: env `BASE_URL` (required), `VERSION` (required), `REQUIRE_LLM` (default 0), `RUN_SELFCHECK` (default 0), `JW_CONTAINER` passthrough. Polls `/api/health` (retry), asserts `ok/service/version`; polls autonomy until `state != starting` (≤60 s), asserts `enabled`, db/http/disk `ok` with fresh `at` (≤180 s), `faults` excludes db/http/disk faults; llm asserted only if `REQUIRE_LLM=1`. Optional selfcheck call (missing container = SKIP inside script, E7). Release workflow docker smoke step delegates to it (`VERSION` from prepare job, `RUN_SELFCHECK=1`, container `jingwei-smoke`) **before** push; keep artifact uploads.

**Edits.** 1 new `tools/e2e/jingwei-smoke.sh` (0755) · 2 `release.yml:205-222` replace inline smoke with script call · 3 new `.github/workflows/ci.yml` · 4 `docs/GX10-ALWAYS-ON.md` CI/smoke note (after D9).

**Checklist.** ☐1 smoke script ☐2 release delegates ☐3 CI workflow ☐4 docs

**Gate.** `bash -n`; YAML venv check as T4. Container-less live run: `BASE_URL=http://hack.local VERSION=2.2.7 bash tools/e2e/jingwei-smoke.sh` — must pass db/http/disk tiers and **report** llm degraded without failing (REQUIRE_LLM unset); with `REQUIRE_LLM=1` it must fail today (negative control, record). Disposable-DB Go gate: locally in CI (workflow run) full pass; on GX10 additionally: `docker exec jingwei-postgres-1 createdb -U jingwei jingwei_ci_tmp`, run `go test -p 1 -count=1 ./...` with DSN to `jingwei_ci_tmp` (record duration/skips; if full suite exceeds one execution window, run at minimum `./server/ ./db/` and record the scoped claim honestly), then `dropdb`. Never point tests at prod `jingwei` DB beyond TestMain schema isolation on a disposable DB. R3.

### T6 — Parity without torch: extract stdlib AU extractor

**Spec.** Move `BANK_FIELD_PATTERNS` (`ocr_spark_engine.py:187-368`), `_australian_today`, `_overlaps`, validators (`:373-438`), and `extract_australian_banking_fields` (`:867-1048`) verbatim into new stdlib-only `scripts/au_field_extractor.py`. Extractor signature gains trailing `nlp_parser=None`; NLP block runs only when a parser is passed. In `ocr_spark_engine.py`: delete moved blocks, import+re-export `BANK_FIELD_PATTERNS, _overlaps, _australian_today, validate_australian_abn/bsb/dob/phone/postcode, extract_australian_banking_fields` (all existing call sites `:857,1258,1344,1454,1507,1568` and `gates_corpus_survey.py:39` keep working), and define the wrapper keeping the exact public signature `(text, line_confidences=None)` delegating with `_nlp`. `parity_dump.py` imports the new module only.

**Edits.** 1 new `au_field_extractor.py` (verbatim move) · 2 `ocr_spark_engine.py` imports/re-export/wrapper, dead blocks removed · 3 `parity_dump.py` lightweight import · 4 new `tests/python/test_au_field_extractor.py` (subprocess isolation: importing extractor leaves `torch/cv2/pandas/duckdb` absent from `sys.modules`; corpus spot-checks; wrapper==pure on synthetic text with `_nlp=None`) · 5 **no edit** to `tests/parity/au_spec_parity.test.mjs` (gate: `git diff --exit-code` on it).

**Checklist.** ☐1 module ☐2 engine re-export/wrapper ☐3 parity_dump ☐4 isolation tests ☐5 parity test untouched

**Gate.** `python scripts/parity_dump.py tests/fixtures/au_corpus.json` succeeds in this workstation Python (no torch); `npm test` full pass (expect 338 pass, 0 fail — record vs baseline 337/1); focused pytest incl. new file; `npm run build`/`lint`; GX10 `python3` (torch present) parity spot-run identical output. R4.

### T7 — Restore drill (corrected per E14/D3) + runbook

**Spec.** New `scripts/ocrdocs_restore_drill.py` (stdlib only, run as root on GX10):
- Backup selection: candidates `/var/lib/ocrdocs-updater/backups/app-*.db` newest-first; copy each (streaming, SHA-256) to scratch; first candidate passing `integrity_check=ok` + readable aggregate counts wins; report its basename/size/SHA-256/age. Corrupt candidates logged by basename only.
- Scratch: `mkdtemp` 0700 under `/var/lib/ocrdocs-updater/restore-drills/work-<ts>/`; copy → `app.db`; record pre-launch counts (`documents, extractions, fields, jobs`, `critical_field_audit` if present, `foreign_key_check` count).
- Child env (built from scratch, nothing inherited except PATH): `HOME=/home/flak3dd`, `NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=<free port found by bind-0 probe, ≤3 retries>` (never 0), `DATABASE_PATH=<scratch>/app.db`, `STORAGE_ROOT=<scratch>/storage`, `MEDICARE_INDEX_PATH=/home/flak3dd/ocrdocs/data/medicare_index.json` (read-only live source; import writes only to scratch DB), `OCRDOCS_HEADSHOTS_DIR/REAR_LICENCES_DIR/THUMBS_DIR/IDENTITY_REVIEW_FILE=<scratch>/…`, `OCRDOCS_BUILD_COMMIT=<release marker>`, `OCRDOCS_QUEUE_WATCH=false`, `OCRDOCS_PURGE_UNVERIFIED=false`, `OCRDOCS_IMPORT_ENABLED=false`, `OCRDOCS_LOCAL_FALLBACK_ENABLED=false`, `OCRDOCS_RESCUE_POLL_SECONDS=3600`, `OCRDOCS_WORKER_SILENCE_SECONDS=999999`, `OCRDOCS_LOCAL_FALLBACK_AFTER_SECONDS=999999`, `OCRDOCS_RESCUE_CLOUD_AFTER_SECONDS=999999`, `OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS=999999`, plus `JWT_SECRET`/`DGX_WORKER_TOKEN` copied in-memory from live `/home/flak3dd/ocrdocs/data/.env` (parse `KEY=VALUE`, never echo/log/store). Cwd = scratch dir (no `.env` there → dotenv cannot inject live paths, E14). Entrypoint absolute: `/usr/bin/node /home/flak3dd/ocrdocs-current/dist/server.cjs`, user `flak3dd` via `runuser`.
- Verify child `/proc/<pid>/cwd` == scratch before any gate call; abort if not.
- Poll `/api/health?deep=1` (≤120 s): assert `data.database.documents` == pre-launch count; then poll `GET /api/jobs/claim` with `Authorization: Bearer <token>` every 5 s (≤60 s) until `resilience.workerPresent==true` (204 or 200 both count; a claimed job affects only the scratch copy). Then run installed `ocrdocs-health-gate --mode deploy --expected-commit <marker>`; require exit 0.
- Stop child (SIGTERM, 10 s, SIGKILL), delete scratch (unless `--keep-restored`), write report JSON `0600` to `/var/lib/ocrdocs-updater/restore-drills/report-<ts>.json` with allowlisted keys only (`backup{basename,bytes,sha256,ageSeconds}, integrity, countsBefore, documentsInHealth, gate{ok,mode}, timings, liveUnchanged` filled by caller comparison). Stdout = same allowlist. No names/IDs/filenames/values/secrets anywhere.
- Off-host variant: `--backup <path>` accepts a T12 copy scp’d into `restore-drills/incoming/` (0600) — same flow.
Unit tests (synthetic temp DBs/backups only): valid/corrupt selection, report allowlist (sentinel secret/PHI strings absent from report+stdout), cwd/env assertion via fake runner, gate-failure path, cleanup on exception.

**Edits.** 1 new drill script · 2 new `tests/python/test_ocrdocs_restore_drill.py` · 3 `docs/GX10_AUTO_UPDATE.md:173-193` drill pointer · 4 new `docs/GX10_RESTORE_DRILL.md` (filled with real aggregate results after execution) · 5 add drill test file to publisher focused pytest list (`publish_live.ps1:194`) **only if** T1 timing stays within budget — else CI-focused job only (record choice).

**Checklist.** ☐1 drill ☐2 unit tests ☐3 docs pointer ☐4 runbook+results ☐5 publisher-list decision

**Gate.** pytest passes; real GX10 drill exits 0 (newest valid backup; report committed to docs as aggregates); live `/api/health` before/after identical (`build_commit`, status, warnings, documents, critical invalid); no scratch remains; `grep` of report/stdout for sentinel/secret patterns empty. R4.

### T8 — Host config as code (OCRdocs side): repo.conf, logrotate, mDNS

**Spec.** Templates: `deploy/gx10/ocrdocs-update.service.d/repo.conf` (exact live content), `deploy/gx10/logrotate-ocrdocs` (exact live block incl. `su root root`), `deploy/gx10/gx10-mdns-aliases.service.d/restart.conf` (exact live drop-in). New root-only `scripts/gx10_reconcile_host.sh` (`--check` default; `--apply`):
- Install/compare templates atomically (`install -m 0644` via tmp+mv): `/etc/systemd/system/ocrdocs-update.service.d/repo.conf`, `/etc/logrotate.d/ocrdocs`, `/etc/systemd/system/gx10-mdns-aliases.service.d/restart.conf`; changed drop-in → `gx10-mdns-aliases` restart only.
- Legacy cleanup: remove `/etc/systemd/system/ocrdocs-mdns-alias.service` + wants symlinks if present (already absent live). Archive stale **user** units: for nick, use `runuser -u nick -- env XDG_RUNTIME_DIR=/run/user/1001 systemctl --user …` (`/run/user/1001` verified present, E17): `is-active` → `disable --now` if active, `daemon-reload`, then `mv` files to `/var/backups/gx10-mdns-legacy/<ts>/`. Bus unavailable → still archive files, warn `user_bus_unavailable` (system config unaffected). Verify afterward: no `avahi-publish` process contains `192.168.4.103`.
- Aliases: current LAN IP via `ip route get 1.1.1.1` src (fallback: keep existing). `/etc/hosts`: ensure `ocr.local`+`hack.local` tokens sit on a line with that IP (append tokens to that line if IP line exists, else append new line); never delete/reorder other entries/comments. `/etc/gx10/mdns-aliases.conf`: append only missing names. Daemon picks up conf in ~1 s; no restart for alias-only changes.
- Verify: `logrotate -d /etc/logrotate.d/ocrdocs` exit 0; `avahi-resolve -n ocr.local/hack.local` == current IP; units `ocrdocs-update.timer/.path`, `gx10-mdns-aliases` active.
- Output per item `OK|CHANGED|DRIFT|WARN` + summary counts; `--check` exits non-zero iff any DRIFT.
Installer (`install_ocrdocs_auto_update.sh`): replace logrotate heredoc with template install; add `repo.conf` install (`install -D`); after enabling timer/path, run reconciler `--apply` — OCR-template failures fatal, mDNS-service-missing WARN-only (fresh-host tolerance).

**Edits.** 1–3 template files · 4 reconciler script · 5 installer logrotate/repo.conf lines (`:79-81` area + replace `:115-129`) · 6 installer reconciler call after `:173` · 7 `package.json:23` add `hostConfigContract.test.mjs` · 8 new contract test (template contents, installer wiring, no heredoc drift, additive-only mDNS logic, `bash -n` when available) · 9 docs section in `GX10_AUTO_UPDATE.md` + install note in `OCR_LOCAL_RESILIENCE.md:108-115`.

**Checklist.** ☐1 repo.conf ☐2 logrotate ☐3 mdns drop-in ☐4 reconciler ☐5 installer templates ☐6 installer call ☐7 contract wired ☐8 contract test ☐9 docs

**Gate.** `npm run test:deployment`; GX10: `--check` (expect only stale-user-unit drift) → `--apply` → `--check` exit 0 → second `--apply` 0 CHANGED; `logrotate -d` 0; both names resolve current IP; unrelated aliases/users byte-preserved (diff limited to intended lines); archive path recorded; units active. R5.

### T9 — Jingwei host templates + backup catalog validation (fenced by D9)

**Spec.** Templates copied from **live host files** into `MERGED/deploy/gx10/`: `jingwei.service` (genericize Description — drop stale “2.0.0”), `jingwei-backup.service`, `jingwei-backup.timer`, `caddy.service.d/restart.conf`, `jingwei.caddy` (original-Host vhost verbatim). New `deploy/gx10/install.sh` (`--check` default): atomic installs + timestamped backups of drifted files under `/var/backups/gx10-config/`, `systemd-analyze verify` new units, `daemon-reload`, enable `jingwei-backup.timer`, Caddy: `caddy validate` (if binary present) then `systemctl reload caddy` (ExecReload) else restart — **host Caddy only; container `abliterated-proxy` config untouched**. Does not deploy/sync Jingwei code (D9 fence). Backup: after `PGDMP` header check and before rename, add `docker exec -i "$PG_CONTAINER" pg_restore --list < "$TMP" >/dev/null` (fail → exit 3, `.part` trap cleans).

**Edits.** 1 `jingwei.service` · 2 backup units · 3 caddy drop-in+vhost · 4 `install.sh`+`README.md` · 5 `deploy/backup.sh:57-64` catalog check · 6 `docs/GX10-ALWAYS-ON.md:188-203` repo-path references (post-D9).

**Checklist.** ☐1–3 templates ☐4 installer ☐5 backup validation ☐6 docs

**Gate.** `bash -n` both scripts; template↔live `diff` clean (except Description line, recorded); GX10 `--check` → `--apply` → `--check` 0 drift; `systemctl start jingwei-backup.service` succeeds and newest dump passes the same `pg_restore --list` externally; `curl hack.local/api/health` ok (autonomy llm state reported as-is, E6). R5.

### T10 — Docs alignment, close-out, refinement

**Spec.** Align: `GX10_AUTO_UPDATE.md` (fast publisher, ledger, monitor, reconcile, drill), `OCR_LOCAL_RESILIENCE.md` (drill/reconcile verify commands; watchdog still optional/not installed), `CRITICAL_FIELDS_REVIEW.md` (E2E), `MERGED/docs/GX10-ALWAYS-ON.md` (templates/CI post-D9), new `GX10_BLACKBOX_MONITOR.md`/`GX10_RESTORE_DRILL.md`/`GX10_HOST_INVENTORY.md`; append execution evidence + refinement log to this plan. Freeze fresh baseline **before** T1 (B0: both repos `rev-parse`/`status`, lint/build/eslint, deployment, focused pytest, `npm test`, `test:browser`, live health/autonomy snapshot, publisher timings) and fill R0–R5 with actuals.

**Edits.** 1–5 doc updates + evidence appendix. **Gate.** Full suite vs R0 (name-set comparison), live both-sites verification, `git status` shows only planned files + pre-existing dirty set, secret/PHI grep clean; ≥3 refinement passes (timing, observability, robustness, security lanes) with I-ID log; stop rule per epic-plan. R5→close.

### T11 — Whole-host inventory, dependency map, boot drill (Tier B)

**Spec.** New read-only `scripts/gx10_inventory.py` (root on GX10): allowlisted JSON — system services (name/active/enabled/NRestarts/Result), nick+flak3dd user services (bus via `/run/user/<uid>`), Docker containers (name/image/status/restart-policy only), timers (name/next), listening sockets (bind addr:port + process **name**), mounts+disk-use%, memory/swap totals, GPU aggregate (`nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total`), DNS resolutions (ocr/hack/gx10), Caddy vhost domain names (parsed, no config bodies), UFW active + listening-port summary. No env values, args, paths under data roots, or secrets. Output: raw JSON to `/var/lib/gx10/inventory-<ts>.json` (0600, not committed) + committed `docs/GX10_HOST_INVENTORY.md` summary with curated dependency/RTO table (owner, depends-on, failure effect, expected recovery) for critical units incl. currently-unhealthy `pf-sniper` (record owner/action or explicit “unowned — operator decision”, E17). Optional host-metrics timer (observe-only): `/usr/local/sbin/gx10-host-metrics` writes allowlisted `/var/lib/gx10/metrics.json` every 5 min (disk %, mem %, PSI avg, GPU util/mem, failed-unit count); monitor (T3) optionally SSH-reads that single fixed path with BatchMode fixed command (no shell args) → alerts `host_disk_high` (≥90%), `host_mem_psi_high`, `host_failed_units>0` for allowlisted critical units only. Boot drill (D10-gated): pre-inventory + health snapshot → operator-window drain (queue idle check) → `systemctl reboot` → post-inventory diff + endpoint matrix; record RTO per critical service. Any unit not recovering = finding ticketed, drill not claimed pass.

**Edits.** 1 inventory script · 2 host-metrics script+timer/service units under `deploy/gx10/` · 3 inventory MD + RTO table · 4 monitor host-metrics reader (T3 extension) · 5 boot-drill runbook section.

**Checklist.** ☐1 inventory ☐2 metrics units ☐3 inventory doc ☐4 monitor extension ☐5 boot runbook

**Gate.** Inventory run twice → identical allowlisted shape, secret/PHI grep clean; metrics file fresh ≤6 min; monitor host alerts fire on synthetic metrics file test; boot drill executed only inside D10 window with before/after diff recorded (or deferred-risk entry). R5.

### T12 — Off-host backup copies + drill-from-copy (Tier B)

**Spec.** Windows task `GX10OffhostBackup` (daily, Register-ScheduledTask as T3): SSH BatchMode `scp` newest-valid OCR `app-*.db` and newest Jingwei `*.dump` from GX10 to `%USERPROFILE%\.gx10-backups\{ocrdocs,jingwei}\` (icacls user-only), only when SHA-256 differs from `manifest.json`; verify post-copy SHA-256; manifest entries `{service, basename, bytes, sha256, copiedAt}` (basenames are timestamped backup names — no PHI); keep newest 7 per service, prune rest. Failures append allowlisted line to `backup.log` (exit non-zero; next monitor run also sees stale manifest → `backup_copy_stale`, T3). Drill-from-copy: scp chosen copy to GX10 `restore-drills/incoming/` (0600) then T7 `--backup` — proves off-host bytes, not just on-host ones.

**Edits.** 1 new `scripts/gx10_offhost_backup.ps1` · 2 contract test in deployment suite · 3 docs section (GX10_AUTO_UPDATE backups) · 4 task install (elevated once for ACL defaults; otherwise current-user).

**Checklist.** ☐1 script ☐2 contract ☐3 docs ☐4 task+first verified copy

**Gate.** First run copies both services, manifest SHAs match GX10 sources (`sha256sum` compare), second run no-ops (unchanged), corruption simulation (truncate temp copy) detected by SelfTest mode, prune keeps 7, T7 drill-from-copy passes once. R5.

## Regression Ledger (fill at execution; criteria fixed now)

Baseline B0 frozen before first edit (commands: both-repo status/HEAD, `npm run lint`, `npm run build`, `npm run lint:eslint`, `npm run test:deployment`, focused pytest set, `npm test`, `npm run test:browser`, live OCR health + Jingwei autonomy snapshot, publisher `status.json`/gate mtimes, GX10 unit states). Verdict rule for every R-row: **PASS iff** no previously-passing test newly fails or skips, no API/behavior change outside ticket scope, live health not degraded by the change; added tests listed by name; the single expected delta is parity 1 fail → 0 (T6).

| R-ID | Batch | Current | Verdict |
|---|---|---|---|
| R0 | Frozen baseline (2026-12-23 planning snapshot: OCR `dcdda57`, Jingwei 2.2.7 degraded-llm; execution refreezes) | <fill B0 actuals> | PENDING |
| R1 | T1–T2 | <fill> | PENDING |
| R2 | T3 | <fill> | PENDING |
| R3 | T4–T5 | <fill> | PENDING |
| R4 | T6–T7 | <fill> | PENDING |
| R5 | T8–T12 + T10 | <fill> | PENDING |

## Scrutiny pass (2026-12-23 revision)

Draft claims re-graded hostilely; sub-10 lines rewritten above. Fixed: stale
baseline/fork facts (F1/F5), drill live-DB + gate impossibility (F2), tautological
freshness (F3), Playwright/GX10 mismatch (F4), CI duplication + LLM requirement
(F6), whole-host scope (F7), vague gates (F8), unmeasured gate split (F9),
elevation/secret/resolver gaps (F10), bus/hosts mechanics (F11). Residual risks
honestly open: A1 webhook unset until operator configures; D9 Jingwei divergence
(potential merge work, sized only after fetch); D10 reboot window unscheduled;
advisory full-Python suite (D8); single-host SPOF remains (off-host backups
mitigate data loss, not downtime).

## Execution & rollback

Logical commits per ticket (ocrdocs `main` via publisher post-T1; MERGED per
D9 outcome). Never commit pre-existing dirty files, council script, reports,
manifests, or raw payloads. Code rollback = git revert; host rollback =
timestamped backups under `/var/backups/gx10-config|gx10-mdns-legacy`;
tasks removable via `-RemoveTask`; OCRdocs live rollback unchanged
(previous-release pointer + verified backups). Refinement: ≥3 passes
(timing/observability/robustness/security) with I-ID log appended here;
“converged within budget” is the strongest claim allowed.

## Appendix A — GX10 E2E investigation record (2026-12-23, read-only)

- Live: OCR `dcdda57` health ok/warnings `[]`/`workerPresent=true`; Jingwei 2.2.7 autonomy `degraded [llm_degraded]` since 2026-12-22T22:25+11 (db/http/disk ok). Both `.local` names → `192.168.1.229`; Tier-A units active/enabled; `pf-sniper` container unhealthy (unowned in draft scope).
- Browsers: no `google-chrome`; snap Chromium 158 present (slow/warn-heavy headless). Playwright 1.62.1 + cache rev1234 launches as nick (`LAUNCH_OK 151.0.7922.34`); 1.65.0 cache incomplete (rev1254 missing); release `node_modules` read-only, no Playwright; `NODE_PATH` useless for ESM.
- Server mechanics: `PORT=0` invalid; prod `JWT_SECRET` required; `BUILD_COMMIT` env-override exists; Medicare resolves vs cwd; claim endpoint dequeues for real; gate needs worker-present + token-configured.
- Jingwei: GX10 checkout @ `bcd36c17` (origin `/srv/git/jingwei.git`) diverges from Windows @ `aa8a4e7e` (object absent locally); selfcheck container-check degrades to SKIP; Go suites need disposable DB + `-p 1`.
- Host: `/run/user/1001` bus present; stale user mDNS units inactive on disk; legacy system mDNS unit already gone; 71 system services, 16 containers sampled for T11.

## Execution record (2026-12-23, GO)

Operator GO accepted the recommended defaults: D1 no fallback (measured),
D2/A1 allowlisted sinks + optional webhook, D3 isolated drill, D5–D8 unchanged,
D9 merge-forward, D10 reboot drill deferred, D11 unchanged. Every ticket below
is backed by a commit or a live observation; nothing is marked done on intent.

### Tickets

| Ticket | Status | Evidence |
|---|---|---|
| T1 | done | `b436d80`: build gate removed from publisher, per-gate `durationMs` + timestamps, 1 MB log rotation, `publishLiveContract.test.mjs`. Five publisher runs 11.3–20.7 s, all gates pass; live deployed. |
| T2 | done | `5ab16e7`: stage labels `preflight|fetch|build|backup|switch|health|worker|control-plane`, `last-failure.json`/`current-run.json` (0600), `on_exit` trap, WAL/SHM rotation. Live failure drill via scratch bare repo: exit 2, ledger fields exact; success removes ledgers; health `5ab16e7` ok. |
| T3 | done | `6d864f1`: observe-only `gx10_blackbox_monitor.ps1`, EventLog source `GX10HealthMonitor`, task `GX10BlackBoxMonitor` (2 min, `LastTaskResult 0`), 13/13 SelfTest then 16/16 after T11. Live closed-port drill wrote `ALERT ocr_health ocr_unreachable`; OCR ok, Jingwei degraded reported truthfully. |
| T4 | done | `35a0a19`: shared Playwright 1.62.1 harness, critical-fields panel E2E, blocking CI browser/Python jobs. 3/3 browser tests pass (critical-fields 5.1 s, reviewFlow 14.5 s); GX10 manual run 5.3 s; thumb-404 fallback documented, not silenced globally. |
| T5 | done | MERGED `be8db17a`: `.github/workflows/ci.yml` (`go vet` + `go test -p 1 -count=1 ./...` on disposable Postgres), `tools/e2e/jingwei-smoke.sh`, release workflow delegates to it. Live: `SMOKE PASS 2.2.7`, `REQUIRE_LLM=1` negative control fails, `RUN_SELFCHECK=1` PASS 18/FAIL 0/SKIP 2. On-host Go gate: db/server/llmrec pass; 4 environmental fails (DNS NXDOMAIN, Chromium shot, 2 traffic-evidence tests) recorded, not hidden. |
| T6 | done | `1c5b876` + `d2a4674` + `bad1970`: stdlib `scripts/au_field_extractor.py`, engine re-exports, parity dump uses it, isolation test. `npm test` 348 pass / 0 fail (baseline was 341/1); parity test byte-unchanged. |
| T7 | done | `55d7ad5`: isolated restore drill + 4 pytest + runbook. Live run: backup integrity ok, 13,710 documents copied and reported, gate ok, `workerPresent` true, 32.1 s; live unchanged (`6bfbb80`, docs 13,710, invalid 0). |
| T8 | done | `2d3821f` (+ later metrics template): repo.conf/logrotate/mDNS drop-in templates, Caddy LAN-IP vhost, reconciler, installer wiring, contract test. Live: check → apply → check = 0 drift; host metrics unit installed and timer active. |
| T9 | done | MERGED `e80b2640`: Jingwei unit/backup/Caddy templates + `deploy/gx10/install.sh`, `deploy/backup.sh` requires `pg_restore --list`. Live: check → apply → check 0 drift (only stale Description changed); backup service run, dump 118,656,117 B, catalog 6,631 entries; autonomy healthy. |
| T10 | done | Docs aligned (`GX10_AUTO_UPDATE`, `OCR_LOCAL_RESILIENCE`, `CRITICAL_FIELDS_REVIEW`, MERGED `GX10-ALWAYS-ON`), new monitor/drill/inventory/off-host/network/chat docs, R-ledger actuals, refinement log below. |
| T11 | done (boot drill deferred per D10) | `0da6a61`: `gx10_inventory.py` (304 services, 100 sockets, 17 containers, GPU 94 %, disk 36.7 %, DNS all 192.168.1.229), `gx10_host_metrics.py` + 5-min timer, monitor host signals with synthetic coverage, `docs/GX10_HOST_INVENTORY.md`. Reboot drill still residual, not claimed. |
| T12 | done | `0da6a61`: `gx10_offhost_backup.ps1` + contract test + `GX10OffhostBackup` task. First run copied OCR 727,896,064 B + Jingwei 118,656,640 B; local SHA == remote; second run NOOP; truncation + prune SelfTest; task `LastTaskResult 0`, next 04:10. Drill-from-copy executed: copied 727,896,064 B file through the `--backup` path, integrity ok, 13,710 documents, gate ok, 41.75 s. |
| T13 (operator add) | done | `6bfbb80`: `/api/chat` tries every local hub model, then Hinoki (`hinoki-offensive`), then Gemini; live response `provider=hub model=muse-glimmer attempts=2`; Hinoki direct probe HTTP 200 `PONG`; Jingwei `hinoki-offensive` profile fixed and autonomy `healthy`. Docs `CHAT_LLM_FALLBACK.md`. |
| T14 (operator add) | done | mDNS published NordVPN `10.5.0.2`; daemon now uses the default-route LAN source. Caddy LAN-IP vhost added. Verified matrix: `ocr.local` 200, `192.168.1.229` 200, `hack.local` 200, `gx10:3000` 200, `100.67.13.78:3000` 200. Docs `GX10_NETWORK_ACCESS.md`. |

### Regression ledger actuals

| R-ID | Actuals | Verdict |
|---|---|---|
| R0 | OCR `dcdda57`, MERGED `9016e7c1`; `npm test` 341 pass/1 parity fail; lint 0; build 0; test:deployment 3; test:browser 1 (contract only); live OK, Jingwei `degraded [llm_degraded]`. | baseline |
| R1 | Publisher timings 11,346–20,721 ms all pass (no fallback needed); failure drill ledgers exact; lint 0. | PASS |
| R2 | Monitor SelfTest 13/13 → 16/16; task Ready, `LastTaskResult 0`, no missed runs; live alert + recovery events. | PASS |
| R3 | Browser 3/3; deployment suite grew 3→15 with no previously-passing test lost; Jingwei Go suites: 4 environmental fails recorded; smoke + selfcheck pass. | PASS with recorded residuals |
| R4 | `npm test` 348/0; parity gate unchanged and green; restore drill exit 0 with exact document count; live health identical. | PASS |
| R5 | Deployment 15/15; reconciler 0 drift both hosts; inventory shape stable; off-host SHA match; chat/network live matrix green. | PASS |

The only expected delta (parity 1 fail → 0) happened in R4. No test was
weakened, skipped, or deleted to reach green; the 4 Go failures are recorded
with their environmental cause.

### Refinement passes

1. **Timing** — restore drill first pass 100.3 s due to repeated copy/hash;
   re-measured 32.1 s after fixing scratch traversal and child-cwd verification.
   Publisher stayed under 21 s with the build gate removed.
2. **Robustness** — mDNS VPN-address defect, plain-IP 404, backup catalog
   (`pg_restore --list`), scratch ownership/traversal, runuser cwd, Jingwei
   deploy-lock collision, publisher temp-path bash invocation — each fixed and
   re-verified; no residual "should work" claims.
3. **Observability/security** — monitor host signals (disk/PSI/failed units),
   off-host manifest staleness, allowlisted reports (0600), no keys/PHI printed;
   `/api/chat` returns provider/model/attempts without upstream bodies.
4. **Network reachability** — LAN mDNS, LAN IP, and Tailscale paths all measured
   from a separate Windows client; `gx10.local:3000` fallback added to hosts.

### Residual risks (open, not hidden)

- D10 reboot drill deferred; RTO table is inferred from unit behaviour, not a
  measured reboot.
- Single-host SPOF; off-host backups protect data, not uptime.
- `pf-sniper` container unhealthy and unowned.
- Four Jingwei Go tests fail on GX10 for environmental reasons (DNS, Chromium,
  traffic fixtures); CI on GitHub runners is the authoritative gate.
- T12 drill-from-copy executed (41.75 s, gate ok); no longer residual.
- T11 metrics memory counters are `[N/A]` with this GPU driver; only utilisation.

### Live UI audit (operator request, 2026-12-23)

`tests/browser/liveAudit.mjs` (`npm run audit:live-ui`) drives the live site:
all three tabs, identity list search, three identity profiles (first/second/last),
profile copy + side-by-side compare/zoom crop + source preview + review panel,
export ZIP HEAD, unassigned document profile, Medicare search/detail/Afterpay
generator, Copilot assistant reply, and 390x844 layouts for every tab plus the
identity profile. Each run writes screenshots + `summary.json` to
`%TEMP%\ocr-live-audit\<ts>\`.

Defects found by it and fixed in this pass:

- **Zoomed crop rendered black**: the unlayered global `img { max-width:100% }`
  outranked Tailwind's layered `max-w-none`, clamping the transformed image to
  the pane width while its scaled height pushed it off-pane. Inline
  `maxWidth:none`; the audit now asserts the zoom image covers the pane centre
  (`src/components/identity/CompareLightbox.tsx`).
- **OCRdocs OOM-killed** at a 543 MB footprint under whole-host memory pressure
  (121 GiB total, 4 GiB available). Added `OOMScoreAdjust=-500` drop-in, wired
  through the reconciler and installer.
- **systemd-resolved stopped answering**, breaking Hinoki/cloud chat and GitHub
  fetches while LAN names worked. Added public `FallbackDNS` and a reconcile
  check for public resolution.
- **Chat 502**: the active hub model took ~40 s and Hinoki intermittently
  returned 502; hub attempts are capped at 20 s and fast failures retry once.

The final 21-check run (after the fixes) is recorded with 0 unexpected HTTP
responses apart from the two documented `/thumb` 404s that trigger the client's
`/file` fallback.
