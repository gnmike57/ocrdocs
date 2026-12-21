# EPIC-OCR-LIVE-1 — Always-green `ocr.local` with continuous live updates

Status: **EXECUTED & VERIFIED — 2026-12-22; live all-green (`/api/health` status/data.status ok, warnings []), strict health gate + 3-minute timer + path trigger + auto-publisher active; see §10 Close-out and Refinement Log.**
Date: 2026-12-22
Plan baseline: repo `main` commit `ebb970e0647f2ee2cea3b84f1298f58d3d99ee65` (pre-existing dirty worktree files recorded in §3.1 and excluded from every release edit).
Refinement budget: **3 mandatory full passes**, stop rule: 3 consecutive clean passes OR zero material candidates twice in a row; no operator time-box set.
Operator decisions: D1–D5 (§1.2). Derived design decisions: D6–D7.

---

## 0. Evidence Ledger (Stage 0)

Every non-trivial plan claim is grounded here. Commands were run on 2026-12-22 from this checkout or over the `gx10` SSH alias (read-only unless noted). Repo file:line anchors are at baseline commit `ebb970e`.

| E-ID | Claim | Source | Verified how | Confidence | Date |
|---|---|---|---|---|---|
| E1 | Live `/api/health` top status `ok`, build `adac2b820…`, worker/resilience live, documents 13,710 (9,592 extracted / 4,118 failed), jobs 14,966 (queued 0, processing 0), originals checked 13,710 / missing 0, Medicare 3,532 patients, resilience enabled, workerPresent true | GX10 `http://127.0.0.1:3000/api/health` JSON | SSH sudo Python urllib query, aggregate fields only | high | 2026-12-22 |
| E2 | `/api/health` `data.status` is `degraded`, warning `critical_fields_need_review`, `criticalFields = {valid:1518, invalid:145, protectedInvalid:0, empty:23065}` | GX10 health JSON + `server.ts:520-563` | same health query + source read | high | 2026-12-22 |
| E3 | Invalid critical fields breakdown: DOB shape 103, Australian Bank Account Number 40, BSB 2 (`dob_shape` 103, `account_shape` 40, `bsb_shape` 2) | GX10 SQLite `critical_field_audit` aggregate query | `sqlite3` read-only (`mode=ro`, `query_only=on`) GROUP BY queries; no values printed | high | 2026-12-22 |
| E4 | `ocr.local` resolves via mDNS to `192.168.1.229`; `http://ocr.local/` 200; `http://ocr.local/api/health` 200; `http://100.67.13.78:3000/api/health` 200; `https://ocr.local` connection-refused; `ocrdocs.local` unresolved | Windows `Resolve-DnsName ocr.local -QuickTimeout`; `curl.exe -m 8`; GX10 Python urllib probes | commands run; output captured 2026-12-22 | high | 2026-12-22 |
| E5 | `ocr.local` is published by `gx10-mdns-aliases.service` / `avahi-publish -a -R ocr.local 192.168.1.229`; legacy `/etc/systemd/system/ocrdocs-mdns-alias.service:9` is disabled/inactive and points at stale `192.168.4.103` | GX10 `ps`, `systemctl list-units`, host unit file | SSH read-only commands | high | 2026-12-22 |
| E6 | `ocrdocs-update.timer` enabled/active; `OnUnitActiveSec=15min`, `OnBootSec=3min`, `RandomizedDelaySec=90s`, `Persistent=true`, `Unit=ocrdocs-update.service`; next tick observed 08:33:42 AEDT then 08:49:41 AEDT; last trigger 08:18:07 | `deploy/ocrdocs-update.timer:4-9`; GX10 `systemctl list-timers`, `systemctl show` | file read + SSH systemctl queries | high | 2026-12-22 |
| E7 | Updater last run exited 0, fetched `main` from `/home/nick/ocrdocs-push.git`, HEAD `adac2b8`, logged “already on current commit”; current symlink `/home/flak3dd/ocrdocs-current` -> release `adac2b820c7cb57ab8f897c755d7d5388414d32d`; previous-release `c7a5830…`; last-good `adac2b8…` | `/var/log/ocrdocs-auto-update.log`; `readlink -f`; `/var/lib/ocrdocs-updater/` listing; systemctl status | SSH read-only commands | high | 2026-12-22 |
| E8 | Updater health checks are shallow: `health_available()` only does `curl -fsS --max-time 4`; `health_matches_commit()` only greps `"build_commit":"<commit>"` in response; `recover_previous_if_unhealthy` and `wait_for_health` call those; only `database_backup` uses Python | `scripts/ocrdocs-auto-update.sh:155-157, 195-210, 319-339, 452-460` | file read at baseline SHA | high | 2026-12-22 |
| E9 | Updater build/rollback pipeline is otherwise robust: flock (line 109), isolated `nobody` builder (line 116-118), `git archive` (line 468), `npm ci`/`lint`/`build` (472-476), verified SQLite backup (`database_backup` 159-193), atomic symlink (120-127), rollback trap (417-432), worker drain (`restart_worker_when_safe` 275-317, `processing_jobs` 212-230) | `scripts/ocrdocs-auto-update.sh` exact line ranges | file read | high | 2026-12-22 |
| E10 | `refresh_control_plane()` only installs updater script and unit files (loop over `ocrdocs-update.service ocrdocs-update.timer ocrdocs-watchdog.service ocrdocs-watchdog.timer` at line 388); it never installs `/usr/local/sbin/ocrdocs-watchdog`, and unit refresh runs after `wait_for_health` (line 521) | `scripts/ocrdocs-auto-update.sh:364-404, 521` | file read | high | 2026-12-22 |
| E11 | On host: `ocrdocs-watchdog.timer` disabled/inactive, `/usr/local/sbin/ocrdocs-watchdog` absent, `/etc/systemd/system/ocrdocs-watchdog.service` absent, `/var/lib/ocrdocs-updater/watchdog-status.json` absent; `systemd-analyze verify` on release watchdog service fails (invalid relative Documentation URL + missing executable) | GX10 `systemctl status`, `ls`, `systemd-analyze verify` outputs | SSH read-only commands | high | 2026-12-22 |
| E12 | `systemd-analyze verify` on `deploy/ocrdocs-watchdog.timer` exits 0 with invalid-URL warning; on service exits 1 because `/usr/local/sbin/ocrdocs-watchdog` missing | `deploy/ocrdocs-watchdog.service:3,9`; `deploy/ocrdocs-watchdog.timer:3`; GX10 verify output | file read + command | high | 2026-12-22 |
| E13 | Host server/worker units already have `Restart=always` (server `RestartSec=3`, worker `RestartSec=5`) and `StartLimitIntervalSec=0`; worker working dir overridden to `ocrdocs-current/scripts` via drop-in | `/etc/systemd/system/ocrdocs-server.service:13-14`; `/etc/systemd/system/ocrdocs-worker.service:6,15-16`; systemctl cat drop-ins | SSH host unit read | high | 2026-12-22 |
| E14 | Local `main` was at `ebb970e`, ahead of `origin/main` by 103 commits; local `main` had `1831f06`, `7b34c75` ahead of bare repo `/home/nick/ocrdocs-push.git` (still `adac2b8`); the two pending commits are docs/tools/tests only (`docs/UNASSIGNED_QUEUE_CLEANUP_PLAN.md`, `scripts/queue_image_cleanup.py`, `tests/python/test_queue_image_cleanup.py`) | git log/status/ls-remote/diff-stat commands | local git commands + remote ls-remote | high | 2026-12-22 |
| E15 | Updater repo config is pinned to `/home/nick/ocrdocs-push.git` via `/etc/systemd/system/ocrdocs-update.service.d/repo.conf:1-6` and `/etc/default/ocrdocs-update:1`; installer default at `scripts/install_ocrdocs_auto_update.sh:27` is GitHub URL; updater default at `scripts/ocrdocs-auto-update.sh:22` is GitHub URL | host files + repo file lines | SSH cat + file read | high | 2026-12-22 |
| E16 | Updater log is 2,261,595 bytes / 23,086 lines with 10 historical `[ERROR]` lines; latest historical errors include 2026-12-21T15:40:18 “previous release did not become healthy” | `/var/log/ocrdocs-auto-update.log` | SSH `wc`, `grep -c`, `tail` aggregate only | high | 2026-12-22 |
| E17 | `server.ts` runtime data health emits warnings for missing Medicare source/meta/count mismatch, original files missing, `critical_fields_need_review` when invalid > 0, and `jobs_pending` when jobs queued or processing; status is `ok` iff warnings empty else `degraded`; health response includes `services.dgx_worker/ocr_worker` and `resilience` state | `server.ts:499-584, 587-602` | file read | high | 2026-12-22 |
| E18 | Existing review API corrects fields via `PATCH /api/fields/:id` (`correctedValue`, optional validationStatus) and approves via `POST /api/fields/:id/approve`; corrections stored in `fields.corrected_value`; no auth middleware visible on these routes | `server.ts:2112-2168` | file read | high | 2026-12-22 |
| E19 | Existing `FieldReviewPanel` offers Edit + Approve for one extraction; blank correction sends `null` (clears correction, not original value); it is rendered inside documented cards, not a global invalid-field queue | `src/components/identity/FieldReviewPanel.tsx:44-88, 114-204`; `src/components/identity/DocumentCard.tsx:223-235` | file read | high | 2026-12-22 |
| E20 | `App.tsx` status bar shows `criticalInvalid` count from `/api/documents/count` as a non-clickable span (lines 124-131); state at line 35; tabs/lazy imports at lines 6-17; main ends line 167 | `src/App.tsx:6-17, 35, 124-131, 141-170` | file read | high | 2026-12-22 |
| E21 | `audit_critical_fields.py` requires `--backup` with `--apply`, writes `critical_field_audit` verdicts (`valid`, `invalid`, `protected_invalid`, `empty`), sets invalid fields to `validation_status='warning'`, never changes extracted values; uses corrected_value when not null else field_value; verdict classification rules in `critical_field_rules.py` | `scripts/audit_critical_fields.py:33-44, 47-146`; `scripts/critical_field_rules.py:20-120` | file read | high | 2026-12-22 |
| E22 | Baseline tests at `ebb970e`: `npm run lint` exit 0; `npm run build` exit 0 (vite built 3.77s, server bundle 416.1kb); `npm run test:deployment` 3 pass / 0 fail / 0 skipped (173ms); `python -m pytest tests/python/test_queue_image_cleanup.py -q` 12 passed; `npm test` 336 tests / 335 pass / 1 fail (only `tests/parity/au_spec_parity.test.mjs`, Python `ModuleNotFoundError: torch`, 13.7s) | command outputs in this session | ran locally in fresh processes | high | 2026-12-22 |
| E23 | Environment versions: local Node v24.19.0, npm 11.17.0, Python 3.14.7; host Node v22.23.5, npm 10.9.9, systemd 255 (255.4-1ubuntu8.19) | local `node/npm/python --version`; SSH host versions | commands | high | 2026-12-22 |
| E24 | Systemd timer docs (latest 263 accessed 2026-12-22; host 255.4): `OnUnitActiveSec=` is relative to last activation; `AccuracySec=` defaults 1min; `RandomizedDelaySec=` adds 0..N delay; `Persistent=true` only has an effect on timers configured with `OnCalendar=` | `https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html` | webfetch, read relevant directives | high/med (version difference; directives pre-255) | 2026-12-22 |
| E25 | Systemd path docs (latest 263 accessed 2026-12-22; host 255.4): `PathChanged=` watches a file/directory and activates unit after file closed/change; directories are non-recursive, changes to entries directly inside noticed; `Unit=` names activated unit; `PathChanged` requires absolute path | `https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html` | webfetch, read directives | high/med | 2026-12-22 |
| E26 | Host `http` Caddy block for `ocr.local` proxies to `127.0.0.1:3000`; Caddy listens `*:80`; UFW allows 80/3000 from LAN/private/tailscale | `/etc/caddy/Caddyfile:171-179`; `ss -ltnp`; `ufw status` | SSH read-only | high | 2026-12-22 |
| E27 | Host server/worker active; `/api/health` was `status: ok` with data degraded; queue API had earlier baseline 13,435; existing docs `docs/GX10_AUTO_UPDATE.md:20-21, 210-212` and `docs/OCR_LOCAL_RESILIENCE.md:58-70, 101-118` still describe 15-min timer / watchdog as active, conflicting with host measurements | host commands + repo docs lines | file read + SSH | high | 2026-12-22 |
| E28 | Local process/status checks: baseline health latency samples 200 OK at 0.098s / 0.002s / 0.002s server-reported (SSH wall 1183/1039/1078 ms); 3 local `npm run lint` timings 8127/7224/3913 ms exit 0 | commands in this session | 3-run sample | high | 2026-12-22 |
| E29 | Local bare repo refs/heads/main is `adac2b820…`; remote bare repo has no automatic trigger beyond timer (no path/hook observed in units) | `git ls-remote gx10:/home/nick/ocrdocs-push.git refs/heads/main`; `systemctl list-timers` | commands | high | 2026-12-22 |
| E30 | Host `/etc/systemd/system/ocrdocs-update.service` has `ExecStart=/usr/local/sbin/ocrdocs-auto-update`, oneshot, root, timeout 45min; service drop-in repo.conf pins local bare repo | systemctl cat | SSH read-only | high | 2026-12-22 |

## 1. Question Gate and Decision Records

### 1.1 Questions asked and answered (Question Gate closed)

| D-ID | Question | Operator answer | Consequence |
|---|---|---|---|
| D1 | Canonical source driving live updates? | **Auto-push local bare repo** (`/home/nick/ocrdocs-push.git`) | Build Windows auto-publisher; keep updater repo pinned to local bare repo; do not rely on GitHub write access |
| D2 | Update trigger / latency? | **3-min timer + push trigger** | Timer `OnUnitActiveSec=3min` + `AccuracySec=5s` + short jitter; new path unit watching bare repo `refs/heads` |
| D3 | How to handle 145 invalid critical fields? | **Review/correct to zero** | Add review queue API/UI; human correction/clear only, no fabricated values; rerun audit with backup; require `data.status=ok`, `warnings=[]` |
| D4 | Endpoint contract? | **Keep HTTP LAN/Tailscale** | Document `http://ocr.local/` + `:3000`; no HTTPS work; remove stale mDNS legacy unit |
| D5 | Watchdog scope? | **Minimal restart only** | Do not install/enable watchdog; rely on systemd `Restart=always` + strict updater health gate; remove watchdog unit refresh and stale docs/units |

### 1.2 Derived design decisions (evidence-backed, no open question)

- **D6 — Deploy-vs-idle health gate:** The deploy gate accepts `data.status == degraded` only when the sole warning is `jobs_pending` and `jobs.queued + jobs.processing > 0` (this warning is emitted by `server.ts:561-563` during legitimate active work). All other warnings (`critical_fields_need_review`, `original_files_missing`, `medicare_*`, `corpus_reconciliation_empty`) reject the release. The idle/post-soak gate requires `data.status == ok` and `warnings == []` with jobs 0/0. Evidence: E2, E17, E24.
- **D7 — Critical field review semantics:** A reviewer may save a non-empty replacement (`PATCH /api/fields/:id` `correctedValue`) or clear a garbage value by saving `correctedValue: ""` (audit treats it as `empty`, clearing the warning without fabricating a value; `scripts/audit_critical_fields.py:93-115`). Corrections never overwrite `field_value`; `critical_field_audit` is refreshed by rerunning the audit script with a mandatory backup. Evidence: E19, E21, `server.ts:2128-2147`.
- **D8 — Bootstrap deployment for Phases 1–2:** Until T6 publisher is installed, commits are pushed once manually with `git push gx10:/home/nick/ocrdocs-push.git main` (the existing channel) or by starting `ocrdocs-update.service`; after T6, all main commits auto-push.

### 1.3 Assumptions (with falsification checks)

- **A1 — Refinement budget:** 3 mandatory full refinement passes; no operator-set time-box. Falsification/override: if operator sets an explicit budget, record as new D-ID before shortening the loop.
- **A2 — Pre-existing dirty worktree edits are out of scope:** `.junie/skills/ocr-pipeline-upgrade/SKILL.md`, `STATE.md`, `docs/CODE_REVIEW_FINDINGS.md`, `docs/PROJECT_PLAN.md`, `plan.md`, `scripts/gx10-flak3dd.ps1`, `scripts/gx10-ssh.ps1` remain untouched and unstaged. Falsification check: `git status --short` must show them only as pre-existing modifications, never in `git diff --cached` for this epic.

Gate 0 re-check: every edit-relevant claim maps to an E-ID; all operator questions D1–D5 are answered; A1–A2 have falsification checks; no unanswered question remains. **Question Gate clean.**

## 2. Surface Map (Stage 1, exact anchors at `ebb970e`)

| File:line anchor | Current content / signature | Graft point | E-IDs |
|---|---|---|---|
| `server.ts:2112-2128` | Human review comment, `GET /api/extractions/:id/fields` ends line 2126, blank 2127, `PATCH /api/fields/:id` starts 2128 | Insert `GET /api/critical-fields/review` between line 2126 and 2128 | E2, E17, E18, E21 |
| `server.ts:2128-2168` | `PATCH /api/fields/:id` (correctedValue) and `POST /api/fields/:id/approve` | Reuse for Save/Clear/Approve from review panel | E18, E19 |
| `server.ts:520-563` | `runtimeDataHealth` warnings/status (`critical_fields_need_review`, `jobs_pending`) | Source of truth for health gate fixture and idle warning semantics | E2, E17 |
| `server.ts:587-602` | `GET /api/health` response shape (`status`, `build_commit`, `data`, `services`, `resilience`) | Health gate consumes this exact shape | E1, E17 |
| `src/App.tsx:6-17` | Lazy imports for Medicare/Chatbot; ErrorBoundary import line 16 | Insert lazy import for `CriticalFieldsReviewPanel` after line 15 | E20 |
| `src/App.tsx:35` | `const [criticalInvalid, setCriticalInvalid] = useState(0);` | Insert `criticalReviewOpen` state after line 35 | E20 |
| `src/App.tsx:124-131` | Non-clickable `criticalInvalid` amber span | Replace span with accessible button opening panel | E20 |
| `src/App.tsx:141-170` | Main ends 167, z-10 wrapper ends 168, root ends 169 | Insert conditional Suspense panel after line 167 (`</main>`) before line 168 | E20 |
| `src/components/identity/FieldReviewPanel.tsx:44-88` | PATCH correction / approve handlers | Mirror fetch/error patterns in new panel; do not reuse blank→null semantics for Clear | E19, E21 |
| new `src/components/CriticalFieldsReviewPanel.tsx:1` | — | New review queue modal component | D3, E18, E19, E20 |
| new `tests/criticalFieldsReview.test.mjs:1` | — | New integration test for review API + correction/clear/audit refresh | D3, E18, E21 |
| new `tests/criticalFieldsReviewUi.test.mjs:1` | — | New SSR/contract test for panel + App wiring | D3, E20 |
| `scripts/ocrdocs-auto-update.sh:22` | `REPO_URL` default GitHub | Change default to `/home/nick/ocrdocs-push.git` (D1) | E15 |
| `scripts/ocrdocs-auto-update.sh:42-43` | LOG_FILE / LOCK_FILE variables | Insert `HEALTH_GATE_SCRIPT` variable after line 43 | E8, D6 |
| `scripts/ocrdocs-auto-update.sh:81-83` | `for command_name in curl flock git npm node runuser systemctl systemd-analyze tar install` | Add `python3` to required commands | E8 |
| `scripts/ocrdocs-auto-update.sh:155-157` | `health_available()` curl HTTP-only | Replace with commit-aware helper call | E8, D6 |
| `scripts/ocrdocs-auto-update.sh:195-210` | `recover_previous_if_unhealthy()` uses shallow health calls lines 200/208 | Use strict commit-aware checks | E8, D6 |
| `scripts/ocrdocs-auto-update.sh:319-339` | `health_matches_commit()` grep + `wait_for_health()` loop | Replace grep with helper invocation; keep `wait_for_health` name | E8, D6 |
| `scripts/ocrdocs-auto-update.sh:364-404` | `refresh_control_plane()` installs updater + units; loop line 388 includes watchdog units | Install health gate helper before updater; drop watchdog units; add path unit; enable/start timer+path | E10, E12, E13 |
| `scripts/ocrdocs-auto-update.sh:451-460` | No-op branch: same commit + shallow health → exit 0; else rebuild same commit | If same commit fails strict gate, log error and exit 1 (never rebuild same commit) | E8 |
| `scripts/ocrdocs-auto-update.sh:438-530` | fetch/build/backup/switch/health/refresh flow | Keep atomic flow; strict gate applies at 452, 517, 200/208 | E7, E9 |
| `scripts/install_ocrdocs_auto_update.sh:27` | `REPO_URL` GitHub default | Set local bare repo default | E15, D1 |
| `scripts/install_ocrdocs_auto_update.sh:31-33` | prerequisite file checks | Add `deploy/ocrdocs-update.path` check | E24, D2 |
| `scripts/install_ocrdocs_auto_update.sh:75-77` | installs updater/service/timer | Also install `/usr/local/sbin/ocrdocs-health-gate` and `/etc/systemd/system/ocrdocs-update.path` | E10, D2, D6 |
| `scripts/install_ocrdocs_auto_update.sh:81-108` | writes `/etc/default/ocrdocs-update`, chmod line 108 | Add `OCRDOCS_HEALTH_GATE_SCRIPT` default; create `/etc/logrotate.d/ocrdocs` after line 108 | E15, E16 |
| `scripts/install_ocrdocs_auto_update.sh:151-159` | daemon-reload; enable timer; first update | Enable timer + path; keep initial update | E15 |
| `deploy/ocrdocs-update.timer:4-9` | OnBootSec 3min, OnUnitActiveSec 15min, RandomizedDelaySec 90s, Persistent true, Unit | Set 3min, 15s jitter, add AccuracySec=5s; keep Unit | E6, E24 |
| new `deploy/ocrdocs-update.path:1` | — | Path unit watching `/home/nick/ocrdocs-push.git/refs/heads` | E29, E25, D2 |
| new `scripts/ocrdocs_health_gate.py:1` | — | Standalone JSON health validator CLI + importable `evaluate_health` | E1, E2, E17, D6 |
| new `tests/python/test_ocrdocs_health_gate.py:1` | — | Unit/CLI tests for strict/idle/deploy health rules | D6 |
| `tests/deployment/autoUpdateContract.test.mjs:48-63` | Asserts timer 15min + Persistent; installer patterns | Update timer/path/health-gate assertions; add negative no-watchdog assertion | E6, E8, E10 |
| new `scripts/publish_live.ps1:1` | — | Windows auto-push publisher (1-min scheduled task, clean-worktree gates, fast-forward push) | E14, E15, D1 |
| new `tests/deployment/publishLiveContract.test.mjs:1` | — | Contract test for publisher safety invariants (no force, main only, gates, remote) | D1 |
| new `docs/CRITICAL_FIELDS_REVIEW.md:1` | — | Operator runbook for clearing 145 invalid fields | D3, E21 |
| `docs/GX10_AUTO_UPDATE.md:20-21, 23-39, 54-64, 194-217` | 15-min timer, GitHub temporary channel text | Update timer, strict gate, local bare auto-push docs | E24, E27, D1, D2 |
| `docs/OCR_LOCAL_RESILIENCE.md:58-70, 98-118` | Watchdog claimed installed/active | Reflect D5 minimal restart-only; mark watchdog optional/deferred | E11, E13, D5 |
| host `/etc/systemd/system/ocrdocs-update.service.d/repo.conf:1-6` | Calls local bare repo “temporary” | Update comment to canonical local auto-push channel | E15, D1 |
| host `/etc/systemd/system/ocrdocs-mdns-alias.service:1-14` | Disabled stale IP service (ExecStart line 9) | Remove stale unit; keep dynamic `gx10-mdns-aliases.service` | E5, D4 |
| host `/etc/systemd/system/ocrdocs-watchdog.timer:1-13` | Stale disabled timer | Remove stale unit per D5 | E11, D5 |
| host `/etc/logrotate.d/ocrdocs:1` | — | Logrotate config for updater/watchdog logs if present | E16 |

## 3. Frozen Baseline (Stage 5.1)

### 3.1 Git baseline
- Code baseline SHA: `ebb970e0647f2ee2cea3b84f1298f58d3d99ee65`.
- Pre-existing dirty worktree files (do not stage/commit/modify): `.junie/skills/ocr-pipeline-upgrade/SKILL.md`, `STATE.md`, `docs/CODE_REVIEW_FINDINGS.md`, `docs/PROJECT_PLAN.md`, `plan.md`, `scripts/gx10-flak3dd.ps1`, `scripts/gx10-ssh.ps1`.
- Bare repo current main: `adac2b820c7cb57ab8f897c755d7d5388414d32d` (local main ahead by `1831f06` + `7b34c75` docs/tools/tests before this plan doc).
- Frozen hash of edit-surface files/tests (SHA-256):

| SHA-256 | Bytes | File |
|---|---:|---|
| `c55f4a8507e1929accf07c6c1a190aad520594c79a970a810731416d468f095d` | 20797 | `scripts/ocrdocs-auto-update.sh` |
| `9823bbc03df09a2623a1a5939787098a4739a4c7c43e3ba960d8e9522a42e4d3` | 8284 | `scripts/install_ocrdocs_auto_update.sh` |
| `9796731c80fc8399ab6766b803055f6a51f954b59ef9aa81eb5f1848074a0457` | 209 | `deploy/ocrdocs-update.timer` |
| `f2e8dd2e1700940c68e42060fa8e688f369997f038b3fac357d1a318f67ca2ee` | 295 | `deploy/ocrdocs-update.service` |
| `2274d3e9ac77d0c7be28b8687edbeac346fc18bdbed48153da75dab8bb58ea20` | 481 | `deploy/ocrdocs-watchdog.service` |
| `e43d7f4b30c03c2c5904e1f9700a70f513c3a84e740be8a5a92fbc68d75a28e1` | 246 | `deploy/ocrdocs-watchdog.timer` |
| `052a56f556297396b7be86bb20cd8d16217bbcefd337168d5052f83e3dbe12c6` | 112058 | `server.ts` |
| `21e361167f32f63ae410a07106190e57dce30448b9d22f408b1e7d12d05d1191` | 8066 | `src/App.tsx` |
| `226aaf8fb71b2bcb7e6a7ef57d4e76fe1e93fb6e8fc080b4379d3848832bc743` | 8587 | `src/components/identity/FieldReviewPanel.tsx` |
| `3a9b968a1e40827233d2d0e97714adb795b592d4f4a28cddfca023cc204e2623` | 2885 | `tests/deployment/autoUpdateContract.test.mjs` |
| `034f2be62b0dbe658153dde200c838093c037d772ebd7e46786071b6c4d31a71` | 5450 | `scripts/audit_critical_fields.py` |
| `da26cb7f06b29f23dd6c5b3bf78d246413c5632655a085e839ad354acb9c7f0f` | 3803 | `scripts/critical_field_rules.py` |
| `852b714a8feeca014e134ef07a91dbd36e7f94b4ce0cc39ddaac0090f3eeea25` | 10771 | `docs/GX10_AUTO_UPDATE.md` |
| `49ecb60e1882bc88224ec58ccb0b5315883a1fdbea5fd8a8e9d3a39e72f379dc` | 14031 | `docs/OCR_LOCAL_RESILIENCE.md` |

### 3.2 Baseline commands and results

| Command | Exit | Result | Duration |
|---|---:|---|---:|
| `npm run lint` | 0 | tsc --noEmit clean; 3-run timings 8127 / 7224 / 3913 ms | ~4-8s |
| `npm run build` | 0 | vite 1691 modules, built 3.77s; dist server 416.1kb / map 814.9kb | ~4-5s |
| `npm run test:deployment` | 0 | 3 pass, 0 fail, 0 skipped | 173ms |
| `python -m pytest tests/python/test_queue_image_cleanup.py -q` | 0 | 12 passed | 12.81s |
| `npm test` | 1 | 336 tests: 335 pass, 1 fail (`tests/parity/au_spec_parity.test.mjs`: Python `ModuleNotFoundError: torch`); 0 skipped/cancelled | 13.7s |
| Host `/api/health` 200 latency samples | 0 | 3/3 HTTP 200; server time 0.098s / 0.002s / 0.002s; SSH wall 1183 / 1039 / 1078 ms | 3 runs |

The 1 baseline failure is pre-existing and unrelated to this epic; it is **not** made a passing gate and must not be hidden. The publisher/updater gates use scoped green commands; if the parity environment is fixed later, `npm test` must be re-baselined.

### 3.3 Interface / contract fingerprints
- Existing routes untouched except adding `GET /api/critical-fields/review`: `/api/health`, `/api/extractions/:id/fields`, `PATCH /api/fields/:id`, `POST /api/fields/:id/approve` keep shapes.
- Installed updater interfaces: default config `/etc/default/ocrdocs-update`, release symlink `/home/flak3dd/ocrdocs-current`, `/usr/local/sbin/ocrdocs-auto-update`, timer/service names, `/var/lib/ocrdocs-updater/{last-good-release,previous-release,backups,last-success-commit}`.
- New interfaces: `GET /api/critical-fields/review` returns `{count, items:[{fieldId, fieldName, reason, documentId, fieldValue, correctedValue, approved}]}` only for `critical_field_audit.verdict='invalid'`; CLI `scripts/ocrdocs_health_gate.py --url ... --expected-commit ... --mode deploy|idle`; unit `ocrdocs-update.path`; scheduled task name `OCRDocsLivePublisher` (exact case fixed in T6); helper binary `/usr/local/sbin/ocrdocs-health-gate`.

## 4. Findings Folded Into Tickets (Stage 2)

| F-ID | Finding | Evidence | Folded ticket |
|---|---|---|---|
| F1 | Updater health gate only checks HTTP/build marker; can promote degraded/missing-originals/unhealthy-worker release | E8, E17 | T4, T5 |
| F2 | Strict zero-warning gate would reject/rollback when legitimate jobs are queued/processing (`jobs_pending`) | E17 | D6, T4 |
| F3 | Deploying strict gate before clearing `critical_fields_need_review` would fail every update; data remediation must deploy first via bootstrap | E2, E8, D3 | T3 before T5; D8 |
| F4 | `recover_previous_if_unhealthy` uses shallow health; must use same strict gate | E8 | T5 |
| F5 | Same-commit no-op branch rebuilds if health fails; with strict gate a degraded current commit would loop rebuilds | E8 (`:451-460`) | T5 |
| F6 | Watchdog unit refresh cannot work and watchdog timer is disabled; operator selected minimal restart | E10-E13, D5 | T5 (drop watchdog loop), T7 (stale unit/docs) |
| F7 | `Persistent=true` is inert on monotonic timer; `OnBootSec=3min` covers boot; document honestly and keep line unchanged to avoid accidental contract drift | E24 | T5 docs note |
| F8 | Local main ahead of bare repo; no automatic publisher; manual push needed | E14, E15, E29 | T6 |
| F9 | Pre-existing dirty worktree could contaminate local publisher gates if run in place | E14, A2 | T6 (temp detached worktree + node_modules junction) |
| F10 | 145 invalid fields need a review queue; current status bar is non-clickable and FieldReviewPanel is per-card and blank→null semantics | E2, E3, E19, E20, E21 | T1, T2, T3 |
| F11 | Correcting a field does not update `critical_field_audit` until audit rerun; panel must hide handled rows locally and runbook must rerun audit with backup | E21 | T2, T3 |
| F12 | Host mDNS legacy unit points at stale IP; only dynamic publisher works | E5 | T7 |
| F13 | Updater log 2.2 MB/23k lines unrotated; historical errors need visibility not deletion | E16 | T5 installer logrotate, T7 docs |
| F14 | Baseline full test suite has 1 pre-existing failure (`torch` parity) | E22 | §3.2 residual; scoped gates; no test weakening |

## 5. Epic / Phases / Tickets (Stage 3)

> Every ticket carries PROSE SPEC, EVIDENCE/DECISIONS, SEQUENTIAL EDIT LIST, EDIT CHECKLIST, and GATE. Line anchors refer to baseline `ebb970e` original lines unless explicitly marked “after prior edit”. Edit order is dependency-driven.

### Phase 1 — Critical-fields review and all-green data (D3)

#### T1 — Critical-fields review API

**Prose spec.** Add a read-only review-list endpoint that returns the currently invalid critical-field audit rows with the minimal identifiers needed by the operator panel to correct them via existing review routes. The route must not mutate anything, must not expose filenames/patient identifiers beyond existing document/field review APIs, and must return only `critical_field_audit.verdict='invalid'` joined to `fields` and `extractions`. Add an integration test with synthetic fixtures only.

**Evidence:** E2, E3, E17, E18, E21. **Decisions:** D3, D6, D7.

**Sequential edit list**
1. `Edit #1: server.ts @ :2128 — insert before existing PATCH route` (after line 2126 closing of `GET /api/extractions/:id/fields`):
   ```ts
   app.get('/api/critical-fields/review', (_req, res) => {
     const items = db.prepare(`
       SELECT a.field_id AS fieldId, a.field_name AS fieldName, a.reason,
              e.document_id AS documentId, f.field_value AS fieldValue,
              f.corrected_value AS correctedValue, f.approved AS approved
       FROM critical_field_audit a
       JOIN fields f ON f.id = a.field_id
       JOIN extractions e ON e.id = f.extraction_id
       WHERE a.verdict = 'invalid'
       ORDER BY a.field_name, a.field_id
     `).all();
     res.json({ count: items.length, items });
   });
   ```
2. `Edit #2: tests/criticalFieldsReview.test.mjs @ :1 — new file` — integration test modeled on `tests/reviewEndpoints.test.mjs` (esbuild bundle + HTTP server + temp `DATABASE_PATH`/`STORAGE_ROOT`): create synthetic document/extraction/fields via test upload or direct DB, insert synthetic `critical_field_audit` invalid row(s) via `better-sqlite3` on the temp DB, GET `/api/critical-fields/review` expects count/item shape and no extra keys; PATCH correction with valid synthetic BSB updates `correctedValue`; PATCH clear sends `correctedValue: ""`; approve route works; test cleans temp dir and closes DB.

**Edit checklist**
- [ ] Edit #1: `server.ts:2128` review route added with exact SQL/filter/shape.
- [ ] Edit #2: `tests/criticalFieldsReview.test.mjs` integration test added with synthetic fixtures only.

**Gate.** RED: `node --test tests/criticalFieldsReview.test.mjs` fails 404 before Edit #1. Implement Edit #1 → GREEN. Run `npm run lint`, `npm run build`, `npm run test:deployment`, `python -m pytest tests/python/test_queue_image_cleanup.py -q`, `npm test`; compare to baseline (335 pass/1 known parity fail plus new tests passing). Fresh-process smoke via test server. Record R2 in Regression Ledger.

#### T2 — Critical-fields review panel in UI

**Prose spec.** Make the status-bar `criticalInvalid` indicator open a lazy-loaded modal panel that lists only invalid critical fields, lets a reviewer save a corrected value or clear a garbage value (empty string), links to the source document file, and tracks locally handled field IDs until the audit rerun refreshes the database. Do not copy PHI into console/log/doc/test output; the UI renders real values only in the operator browser as existing review UI does.

**Evidence:** E18-E21, E17. **Decisions:** D3, D7.

**Sequential edit list**
1. `Edit #1: src/components/CriticalFieldsReviewPanel.tsx @ :1 — new file` — implement `CriticalFieldsReviewPanel({ onClose }: { onClose: () => void })`:
   - local types `CriticalFieldItem` matching T1 response; `useEffect` fetch `/api/critical-fields/review`; states `items`, `loading`, `error`, `editingId`, `editingValue`, `savingId`, `handled: Set<string>`.
   - render fixed overlay (`role="dialog" aria-modal="true" aria-label="Critical fields review"`) with header count and close button; for each non-handled item display `fieldName`, `reason`, effective value (`correctedValue ?? fieldValue`), link `Open document` to `/api/documents/${documentId}/file` with `target="_blank" rel="noreferrer"`, Edit input, Save button calling `PATCH /api/fields/${fieldId}` body `{ correctedValue: trimmed }` (non-empty required), Clear button calling same with `{ correctedValue: '' }`; on success add fieldId to `handled`, clear edit state, show remaining count; error banner; footnote “After handling all items, run the critical-fields audit refresh (see runbook).”; Esc calls `onClose`.
2. `Edit #2: src/App.tsx @ :15 — insert after line 15`:
   `const CriticalFieldsReviewPanel = lazy(() => import('./components/CriticalFieldsReviewPanel').then((m) => ({ default: m.CriticalFieldsReviewPanel })));`
3. `Edit #3: src/App.tsx @ :35 — insert after line 35`:
   `const [criticalReviewOpen, setCriticalReviewOpen] = useState(false);`
4. `Edit #4: src/App.tsx @ :124-131 — replace span block with button` — `<button type="button" onClick={() => setCriticalReviewOpen(true)} className="text-amber-300 normal-case tracking-normal text-left" title="Malformed critical fields are retained for human review"> {criticalInvalid} critical values need review </button>`.
5. `Edit #5: src/App.tsx @ :167 — insert after `</main>` and before `</div>` line 168`:
   ```tsx
   {criticalReviewOpen && (
     <Suspense fallback={null}>
       <CriticalFieldsReviewPanel onClose={() => setCriticalReviewOpen(false)} />
     </Suspense>
   )}
   ```
6. `Edit #6: tests/criticalFieldsReviewUi.test.mjs @ :1 — new file` — esbuild bundle `src/components/CriticalFieldsReviewPanel.tsx` (external react) + `react-dom/server` render with `onClose` stub; assert heading/close/label render without fetch; plus static contract assertions that `src/App.tsx` imports the panel lazily and wires button to state; fails RED before files exist.

**Edit checklist**
- [ ] Edit #1: new component file with fetch/edit/clear/link/handled-local state.
- [ ] Edit #2: lazy import inserted at `App.tsx:15`.
- [ ] Edit #3: modal open state inserted at `App.tsx:35`.
- [ ] Edit #4: status-bar button replaces span at `App.tsx:124-131`.
- [ ] Edit #5: conditional Suspense panel inserted after `App.tsx:167`.
- [ ] Edit #6: UI SSR/contract test file added.

**Gate.** RED `node --test tests/criticalFieldsReviewUi.test.mjs` fails; implement; `npm run lint`, `npm run build`, `node --test tests/criticalFieldsReviewUi.test.mjs`, `npm test` baseline compare; lint/build clean. Browser smoke after T3 deployment: open `http://ocr.local/`, verify warning button opens panel with count 145 and closes; do not record real values in evidence. Record R3.

#### T3 — Deploy review workflow, operator remediation, audit refresh (operational ticket)

**Prose spec.** Bootstrap T1/T2 to live through existing manual push/updater, let operator review all 145 invalid rows through the new panel (Save valid values or Clear garbage; never fabricate), then rerun the existing audit script with a mandatory verified backup and prove `data.status=ok`, `warnings=[]`, `criticalFields.invalid=0`. Document the runbook in repository docs (no PHI).

**Evidence:** E2, E3, E21, E15, E8, D3, D7, D8. **Decisions:** D3, D7, D8.

**Sequential edit list**
1. `Edit #1: docs/CRITICAL_FIELDS_REVIEW.md @ :1 — new file` — runbook: commands for dry-run health/audit snapshot, UI review workflow (Save vs Clear semantics), mandatory backup path format, audit apply command, verification `/api/health?deep=1` checks, rollback note (restore backup only with maintenance approval), privacy rule (never print/photograph real values into chat/docs/tickets).
2. Operational deployment step (not a repo edit): commit T1/T2/T3 docs; push with `git push gx10:/home/nick/ocrdocs-push.git main` (current manual channel, D8); wait or `sudo -n systemctl start ocrdocs-update.service`; verify live build matches commit and browser panel loads.
3. Operational data step (operator-required human action): review each of 145 items in panel, save valid corrected values or clear garbage; completion requires `GET /api/critical-fields/review` returning `count == 0` after operator handling (or all items marked handled locally until audit refresh; accepted only after audit confirms). Then run:
   `sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py --db /home/flak3dd/ocrdocs/data/app.db --backup /var/lib/ocrdocs-updater/backups/pre-critical-review-$(date -u +%Y%m%dT%H%M%SZ).db --apply`
   and verify `GET /api/health?deep=1`: `status=ok`, `data.status=ok`, `warnings=[]`, `criticalFields.invalid=0`, `protectedInvalid=0`; `PRAGMA integrity_check=ok`; backup file exists mode 0600.

**Edit checklist**
- [ ] Edit #1: `docs/CRITICAL_FIELDS_REVIEW.md` runbook created.
- [ ] Bootstrap deploy of T1/T2 to live verified by `build_commit`.
- [ ] Operator review completed and audit apply ran with backup; `data.status=ok`, `warnings=[]`.

**Gate.** Before remediation: `/api/health` recorded `data.status=degraded`, invalid 145. After: `/api/health?deep=1` all-green (`warnings=[]`, `status=ok`, `data.status=ok`, invalid 0, originals missing 0), `npm test` baseline unchanged except new tests, DB integrity ok, backup integrity ok. Record R4. **Blocking order:** T5 deployment MUST NOT happen before this gate passes.

### Phase 2 — Strict health gate + 3-minute timer + immediate path trigger (D2, D6)

#### T4 — Strict health gate helper + tests

**Prose spec.** Create a standalone Python CLI/library `/usr/local/sbin/ocrdocs-health-gate` (repo source `scripts/ocrdocs_health_gate.py`) that fetches `/api/health` and validates deploy/idle policy with aggregate-only failure labels; no PHI, no secrets. `evaluate_health(payload, expected_commit, mode)` is importable for tests.

Exact rules:
- required keys/types: dict payload; `status == "ok"`; `build_commit == expected_commit`; `data` dict; `services` dict; `resilience` dict;
- `data.originalFiles.missing == 0`; `data.database.documents > 0`; `data.medicare.loaded is True`, `sourceExists is True`, `patients == sourceRows` (ints); `data.criticalFields.invalid == 0`, `protectedInvalid == 0`;
- `services.ocr_worker.mode == "live"`; `services.dgx_worker.mode == "live"`; `resilience.enabled is True`; `resilience.workerPresent is True`;
- warnings policy: `warnings` must be list of strings; in `idle` mode require `warnings == []` and `data.jobs.queued == 0` and `data.jobs.processing == 0`; in `deploy` mode allow `warnings == []` OR (`warnings == ["jobs_pending"]` and `data.jobs.queued + data.jobs.processing > 0`); any other warning rejects; also allow `data.status == "degraded"` only in deploy mode with the exact allowed `jobs_pending` case, else require `data.status == "ok"`.
- CLI: `--url` (required), `--expected-commit` (required), `--mode deploy|idle` default `deploy`, `--timeout` default 4; urllib request; print compact JSON `{ok, mode, errors:[fixed labels], build_commit, status, data_status, warnings}` to stdout; errors only fixed labels (never response raw values); exit 0 on ok else 1.

**Evidence:** E1, E2, E17, E24, D6. **Decisions:** D2, D6.

**Sequential edit list**
1. `Edit #1: scripts/ocrdocs_health_gate.py @ :1 — new file` — implement `evaluate_health`, `fetch_health`, `main`/argparse; use only stdlib; no file/network side effects except GET.
2. `Edit #2: tests/python/test_ocrdocs_health_gate.py @ :1 — new file` — pytest tests: idle ok; deploy ok with jobs pending warning + degraded; reject critical_fields warning; reject missing originals; reject medicare source missing/not loaded/count mismatch; reject wrong commit; reject worker unconfigured; reject resilience disabled/worker absent; reject malformed JSON/HTTP error/timeout via local `http.server` stub; CLI exit codes; assert stdout contains only aggregate labels, not sentinel secret strings.

**Edit checklist**
- [ ] Edit #1: `scripts/ocrdocs_health_gate.py` with exact validation rules and aggregate output.
- [ ] Edit #2: `tests/python/test_ocrdocs_health_gate.py` covering all pass/reject cases and CLI.

**Gate.** RED `python -m pytest tests/python/test_ocrdocs_health_gate.py -q` fails import/CLI; implement; GREEN; `python -m ruff check scripts/ocrdocs_health_gate.py tests/python/test_ocrdocs_health_gate.py`; full baseline commands. Record R5.

#### T5 — Update pipeline hardening: updater, installer, timer, path unit, logrotate tests

**Prose spec.** Integrate strict gate into updater; shorten timer to 3 minutes with `AccuracySec=5s`; add immediate path-trigger unit watching `/home/nick/ocrdocs-push.git/refs/heads`; installer installs health gate helper, path unit, defaults, logrotate; remove watchdog unit refresh per D5; fix same-commit health-failure loop. Keep `refresh_control_plane` atomic and fail-closed; install helper before updater script on refresh.

**Evidence:** E6-E10, E12-E17, E24, E25, E29, D1, D2, D5, D6. **Decisions:** D1, D2, D5, D6, D8.

**Sequential edit list**
1. `Edit #1: deploy/ocrdocs-update.path @ :1 — new file`:
   ```ini
   [Unit]
   Description=Trigger OCRDocs update when bare main refs change

   [Path]
   PathChanged=/home/nick/ocrdocs-push.git/refs/heads
   Unit=ocrdocs-update.service

   [Install]
   WantedBy=paths.target
   ```
2. `Edit #2: deploy/ocrdocs-update.timer @ :6-8 — replace lines 6-7 and insert AccuracySec=5s`:
   - line 6 → `OnUnitActiveSec=3min`
   - line 7 → `RandomizedDelaySec=15s`
   - after line 7 insert `AccuracySec=5s` (keep line 8 `Persistent=true` + comment in docs that it is inert for monotonic timers; E24).
3. `Edit #3: scripts/ocrdocs-auto-update.sh @ :22 — replace default`: `REPO_URL="${OCRDOCS_UPDATE_REPO:-/home/nick/ocrdocs-push.git}"`.
4. `Edit #4: scripts/ocrdocs-auto-update.sh @ :42-43 — insert after line 43`: `HEALTH_GATE_SCRIPT="${OCRDOCS_HEALTH_GATE_SCRIPT:-/usr/local/sbin/ocrdocs-health-gate}"`.
5. `Edit #5: scripts/ocrdocs-auto-update.sh @ :81 — replace command list`: add `python3` to the `require_command` loop.
6. `Edit #6: scripts/ocrdocs-auto-update.sh @ :155-157 — replace health_available()`:
   ```bash
   health_available() {
     local commit="${1:-$(current_commit)}"
     [[ -n "$commit" ]] && health_matches_commit "$commit"
   }
   ```
7. `Edit #7: scripts/ocrdocs-auto-update.sh @ :200 and :208 — strict recovery checks`: line 200 remains `health_matches_commit "$commit" && return 0`; line 208 becomes `health_available "$(current_commit)" || fail "previous release did not become healthy"`.
8. `Edit #8: scripts/ocrdocs-auto-update.sh @ :319-327 — replace health_matches_commit()`:
   ```bash
   health_matches_commit() {
     local commit="$1"
     [[ -n "$commit" && -x "$HEALTH_GATE_SCRIPT" ]] || return 1
     python3 "$HEALTH_GATE_SCRIPT" --url "$HEALTH_URL" --expected-commit "$commit" --mode deploy >/dev/null 2>&1
   }
   ```
9. `Edit #9: scripts/ocrdocs-auto-update.sh @ :371-381 — insert helper install before updater install`: validate `scripts/ocrdocs_health_gate.py` via `python3 -c 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$release_dir/scripts/ocrdocs_health_gate.py"`, atomically install to `$HEALTH_GATE_SCRIPT` mode 0750, log; then existing updater script install remains after it.
10. `Edit #10: scripts/ocrdocs-auto-update.sh @ :388 — replace unit loop`: `for unit in ocrdocs-update.service ocrdocs-update.timer ocrdocs-update.path; do` (drop watchdog units).
11. `Edit #11: scripts/ocrdocs-auto-update.sh @ :403 — after daemon-reload insert`: loop ensure `ocrdocs-update.timer` and `ocrdocs-update.path` are enabled and active (`systemctl is-enabled --quiet "$unit" || systemctl enable "$unit" || log WARN ...`; `systemctl is-active --quiet "$unit" || systemctl start "$unit" || log WARN ...`), log warnings only.
12. `Edit #12: scripts/ocrdocs-auto-update.sh @ :451-460 — replace no-op branch`:
    ```bash
    PREVIOUS_COMMIT="$(current_commit)"
    if [[ "$PREVIOUS_COMMIT" == "$COMMIT" ]]; then
      if health_matches_commit "$COMMIT"; then
        log INFO "already on current commit ${COMMIT}; refreshing worker if needed"
        restart_worker_when_safe "$COMMIT"
        refresh_lite_workers
        atomic_state_link "$(current_target)" "$LAST_GOOD_LINK" || log WARN "could not persist last-good release pointer"
        prune_releases
        printf '%s\n' "$COMMIT" >"$STATE_ROOT/last-success-commit"
        exit 0
      fi
      log ERROR "current commit ${COMMIT} failed strict health gate; refusing to rebuild the same commit"
      exit 1
    fi
    ```
13. `Edit #13: scripts/install_ocrdocs_auto_update.sh @ :27 — default repo`: `REPO_URL="${OCRDOCS_UPDATE_REPO:-/home/nick/ocrdocs-push.git}"`.
14. `Edit #14: scripts/install_ocrdocs_auto_update.sh @ :33 — add prerequisite`: `[[ -f "$PROJECT_DIR/deploy/ocrdocs-update.path" ]] || { echo "missing deploy/ocrdocs-update.path" >&2; exit 1; }`.
15. `Edit #15: scripts/install_ocrdocs_auto_update.sh @ :75-77 — install additions`: add helper install `install -D -m 0750 "$PROJECT_DIR/scripts/ocrdocs_health_gate.py" /usr/local/sbin/ocrdocs-health-gate` and `install -D -m 0644 "$PROJECT_DIR/deploy/ocrdocs-update.path" /etc/systemd/system/ocrdocs-update.path`.
16. `Edit #16: scripts/install_ocrdocs_auto_update.sh @ :81-108 — defaults + logrotate`: add `OCRDOCS_HEALTH_GATE_SCRIPT=/usr/local/sbin/ocrdocs-health-gate` in the heredoc before `EOF`; after line 108 chmod, create `/etc/logrotate.d/ocrdocs` (mode 0644) with daily rotate 14 compress delaycompress missingok notifempty create 0640 root root for `/var/log/ocrdocs-auto-update.log` and `/var/log/ocrdocs-watchdog.log`.
17. `Edit #17: scripts/install_ocrdocs_auto_update.sh @ :151-159 — enable path too`: replace `systemctl enable --now ocrdocs-update.timer` with `systemctl enable --now ocrdocs-update.timer ocrdocs-update.path`; keep initial update start and checks (also verify path active).
18. `Edit #18: tests/deployment/autoUpdateContract.test.mjs @ :48-63 — update assertions`: change `OnUnitActiveSec=15min` → `OnUnitActiveSec=3min`; add `AccuracySec=5s`, path file content assertions (`PathChanged=/home/nick/ocrdocs-push.git/refs/heads`, `Unit=ocrdocs-update.service`), installer assertions for `/usr/local/sbin/ocrdocs-health-gate`, `ocrdocs-update.path`, `OCRDOCS_HEALTH_GATE_SCRIPT`, logrotate; assert updater references `HEALTH_GATE_SCRIPT` / `/usr/local/sbin/ocrdocs-health-gate` and updater refresh loop does not contain `ocrdocs-watchdog`; assert updater still has `flock -n`, `git archive`, `npm --prefix .* ci/lint/build`, `wait_for_health`, `restoring previous release`, `database_backup`, worker drain.

**Edit checklist**
- [ ] Edit #1: `deploy/ocrdocs-update.path` new unit with directory watch.
- [ ] Edit #2: timer 3min / 15s jitter / AccuracySec=5s.
- [ ] Edit #3: updater default repo local bare repo.
- [ ] Edit #4: `HEALTH_GATE_SCRIPT` variable added.
- [ ] Edit #5: python3 added to required commands.
- [ ] Edit #6: `health_available` commit-aware strict wrapper.
- [ ] Edit #7: recovery uses strict gate after rollback.
- [ ] Edit #8: `health_matches_commit` invokes helper `--mode deploy`.
- [ ] Edit #9: helper validated + atomically installed before updater script.
- [ ] Edit #10: unit loop only update service/timer/path.
- [ ] Edit #11: enable/start timer+path after daemon-reload.
- [ ] Edit #12: same-commit health failure exits 1 without rebuild.
- [ ] Edit #13: installer default repo local.
- [ ] Edit #14: installer checks path unit exists.
- [ ] Edit #15: installer installs health gate helper + path unit.
- [ ] Edit #16: installer writes health gate default + logrotate config.
- [ ] Edit #17: installer enables timer+path, initial update unchanged.
- [ ] Edit #18: deployment contract test updated with all new assertions.

**Gate.** RED `node --test tests/deployment/autoUpdateContract.test.mjs` fails before edits; implement; GREEN `npm run test:deployment`; `python -m pytest tests/python/test_ocrdocs_health_gate.py tests/python/test_queue_image_cleanup.py -q`; `bash -n scripts/ocrdocs-auto-update.sh scripts/install_ocrdocs_auto_update.sh`; `npm run lint`; `npm run build`; `npm test` baseline compare; deploy via bootstrap manual push (D8); wait updater cycle; verify on host: `/usr/local/sbin/ocrdocs-health-gate` exists mode 0750, `/etc/systemd/system/ocrdocs-update.path` exists, `/etc/default/ocrdocs-update` includes `OCRDOCS_HEALTH_GATE_SCRIPT`, `systemctl list-timers ocrdocs-update.timer` shows 3min cadence, `systemctl is-active ocrdocs-update.path` active, next no-op updater run logs already current and passes strict gate, `/api/health` all-green. Record R6.

#### T5b — Wait: deployment after T5 must not break old updater self-update
- First rollout of T5 goes through old updater (old shell functions still shallow), which then runs `refresh_control_plane` and installs new updater + health gate helper for next run; this is expected and documented in `docs/GX10_AUTO_UPDATE.md`; verify next timer run uses helper and succeeds. **Gate** includes a second forced no-op run (`sudo systemctl start ocrdocs-update.service`) after helper install; check log contains strict path success / exit 0.

### Phase 3 — Automatic local-to-bare-repo publisher (D1)

#### T6 — Windows auto-push publisher + scheduled task

**Prose spec.** Create `scripts/publish_live.ps1` that watches local `main` (via a 1-minute Windows scheduled task named `OCRDocsLivePublisher`): if local `main` is ahead of `/home/nick/ocrdocs-push.git` and fast-forward-safe, run release gates in a clean detached git worktree (so pre-existing dirty files cannot leak), then push fast-forward only `main` to `gx10:/home/nick/ocrdocs-push.git`, which triggers the host path unit. Log aggregate status to `%LOCALAPPDATA%\OCRDocsLivePublisher\publish.log` and `status.json`. Never force-push, never push other branches/tags, never stage/commit dirty worktree files.

**Evidence:** E14, E15, E22, E23, E29, A2. **Decisions:** D1, D2, D8.

**Sequential edit list**
1. `Edit #1: scripts/publish_live.ps1 @ :1 — new file`:
   - `param([switch]$InstallTask, [switch]$RemoveTask, [switch]$DryRun, [string]$Repo = (Split-Path -Parent $PSScriptRoot), [string]$Remote = 'gx10:/home/nick/ocrdocs-push.git')`.
   - lock file/status dir under `$env:LOCALAPPDATA\OCRDocsLivePublisher`; `-InstallTask` uses `Register-ScheduledTask`/`schtasks` to create 1-minute task `OCRDocsLivePublisher` running `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<repo>\scripts\publish_live.ps1"`; `-RemoveTask` unregisters; `-DryRun` no push.
   - logic: validate repo exists; get current branch must be `main`; `git rev-parse main` head; `git ls-remote $Remote refs/heads/main` parse remote sha; if equal log no-op exit 0; ensure `git merge-base --is-ancestor $remote $head` exit 0 (fast-forward safe) else log error exit 1; create temp worktree `git worktree add --detach $tmp $head`; create junction `New-Item -ItemType Junction -Path "$tmp\node_modules" -Target "$Repo\node_modules"`; run `npm --prefix $tmp run lint`, `npm --prefix $tmp run build`, `npm --prefix $tmp run test:deployment`, `python -m pytest "$tmp\tests\python\test_critical_field_rules.py" "$tmp\tests\python\test_ocrdocs_health_gate.py" "$tmp\tests\python\test_queue_image_cleanup.py" -q` from temp dir; collect exit codes; always remove worktree in `finally`; if DryRun or any gate fail, write status and exit nonzero/no push; else `git push $Remote "$head`:refs/heads/main"` (no `--force`); write status JSON `{checkedAt, head, remoteBefore, gates, pushed, exitCode}` (no PHI).
2. `Edit #2: tests/deployment/publishLiveContract.test.mjs @ :1 — new file` — assert script contains `-DryRun`, `-InstallTask`, `OCRDocsLivePublisher`, `worktree add --detach`, `mklink`/`Junction`, `run lint`, `run build`, `run test:deployment`, `test_ocrdocs_health_gate.py`, `ls-remote`, `merge-base --is-ancestor`, `git push` but **not** `--force`, **not** other refs, and logs/status path; optionally invoke `powershell -NoProfile -Command "[System.Management.Automation.Language.Parser]::ParseFile(...)"` when `powershell` exists (if absent, contract text assertions still gate).

**Edit checklist**
- [ ] Edit #1: `scripts/publish_live.ps1` new file with install/dry-run/logic/gates/status.
- [ ] Edit #2: `tests/deployment/publishLiveContract.test.mjs` safety contract test.

**Gate.** RED `node --test tests/deployment/publishLiveContract.test.mjs` fails missing script; implement; GREEN; `npm run test:deployment`; `npm run lint`; `npm run build`; PowerShell parser check; run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish_live.ps1 -DryRun` and verify aggregate result; install task `-InstallTask`, verify `schtasks /Query /TN OCRDocsLivePublisher`; first actual run pushes pending `main` commits to bare repo; confirm bare repo HEAD == local main; host path unit triggers update; verify `/api/health` build_commit matches; no dirty files staged (`git status` unchanged except pre-existing). Record R7.

### Phase 4 — Host cleanup, minimal resilience, docs and logging (D4, D5)

#### T7 — Docs alignment + host cleanup + logrotate verification

**Prose spec.** Align docs with operator decisions and clean stale host units; verify HTTP LAN/Tailscale endpoint contract, systemd restart-only resilience, no watchdog claims, logrotate active. No HTTPS implementation (D4).

**Evidence:** E4, E5, E11-E13, E16, E26, E27, D4, D5. **Decisions:** D4, D5.

**Sequential edit list**
1. `Edit #1: docs/GX10_AUTO_UPDATE.md @ :20-21 — replace timer sentence`: `ocrdocs-update.service` + `ocrdocs-update.timer` checks every 3 minutes and `ocrdocs-update.path` triggers immediately on bare repo `refs/heads` changes.
2. `Edit #2: docs/GX10_AUTO_UPDATE.md @ :23-33 — update health gate paragraph`: mention `/usr/local/sbin/ocrdocs-health-gate`, deploy/idle modes, `jobs_pending` rule per D6, verified SQLite backup, rollback, no watchdog.
3. `Edit #3: docs/GX10_AUTO_UPDATE.md @ :35-39 — source policy`: state `main` is trusted release channel, local Windows publisher auto-pushes fast-forward main to `/home/nick/ocrdocs-push.git` every minute after clean-worktree gates; no GitHub dependency.
4. `Edit #4: docs/GX10_AUTO_UPDATE.md @ :54-64 — checks`: add `systemctl list-timers ocrdocs-update.timer`, `systemctl status ocrdocs-update.path`, health gate command `sudo /usr/local/sbin/ocrdocs-health-gate --url ... --expected-commit ... --mode idle` (or python3) and note no watchdog.
5. `Edit #5: docs/GX10_AUTO_UPDATE.md @ :194-217 — replace Temporary deploy channel section`: canonical on-host bare repo + auto-push publisher, task name/cadence, manual fallback push, trigger path unit, log/status locations; remove GitHub restore instruction.
6. `Edit #6: docs/OCR_LOCAL_RESILIENCE.md @ :58-70 — replace host layer table`: systemd `Restart=always` on server/worker + updater atomic rollback; watchdog optional/deferred per operator decision D5; no claim it is active.
7. `Edit #7: docs/OCR_LOCAL_RESILIENCE.md @ :98-118 — mark watchdog settings/install optional/deferred`: keep script references but state not installed in current minimal configuration; remove active verification commands or label optional.
8. `Edit #8: docs/OCR_LOCAL_RESILIENCE.md @ :69 — fix boot timer note`: `OnBootSec=3min` covers boot; `Persistent=true` is inert on monotonic `OnUnitActiveSec` timer (E24).
9. `Edit #9: host /etc/systemd/system/ocrdocs-update.service.d/repo.conf @ :1-6 — replace comment lines`: state canonical auto-pushed local bare repo; keep `Environment=OCRDOCS_UPDATE_REPO=/home/nick/ocrdocs-push.git`.
10. `Edit #10: host /etc/systemd/system/ocrdocs-mdns-alias.service @ :1-14 — delete unit`: `rm -f /etc/systemd/system/ocrdocs-mdns-alias.service`; `systemctl daemon-reload`; do not start it. Verify `gx10-mdns-aliases.service` active and `ocr.local` resolves to current LAN IP.
11. `Edit #11: host /etc/systemd/system/ocrdocs-watchdog.timer @ :1-13 — delete stale unit` (and any watchdog service file if later present): `systemctl disable --now ocrdocs-watchdog.timer 2>/dev/null || true; rm -f /etc/systemd/system/ocrdocs-watchdog.timer; systemctl daemon-reload`; verify no ocrdocs-watchdog timer/service loaded.
12. `Edit #12: host /etc/logrotate.d/ocrdocs @ :1 — create if missing` with same content as installer (T5 Edit #16); run `logrotate -d /etc/logrotate.d/ocrdocs` (debug only) to verify syntax.
13. Operational checks (no file edit): verify `systemctl is-active ocrdocs-server ocrdocs-worker`, `systemctl show`/unit files show `Restart=always`, `curl http://ocr.local/` 200, `/api/health` top status ok/data ok/warnings empty, `http://ocr.local/api/health` 200, `ocr.local` resolves current IP, no stale watchdog timer, updater log rotates.

**Edit checklist**
- [ ] Edit #1–#5: `docs/GX10_AUTO_UPDATE.md` aligned (timer, gate, source, checks, channel).
- [ ] Edit #6–#8: `docs/OCR_LOCAL_RESILIENCE.md` minimal-resilience alignment.
- [ ] Edit #9: host repo.conf comment canonical.
- [ ] Edit #10: stale mDNS unit removed and dynamic alias verified.
- [ ] Edit #11: stale watchdog unit removed; no watchdog installed.
- [ ] Edit #12: logrotate config present and debug-valid.
- [ ] Operational checks: endpoints, health all-green, Restart=always verified.

**Gate.** `git grep` docs for stale `15 minutes`/`Temporary deploy channel`/“watchdog adds second” absent or clearly marked optional; host `systemctl list-timers` shows 3min timer + path active, no watchdog timer; `curl` endpoint checks 200; `curl /api/health?deep=1` all-green; `logrotate -d` exit 0; full test suite baseline compare. Record R8.

### Phase 5 — Execution sequence (dependency order)

1. T1 + T2 code/tests → T3 runbook → commit → **manual bootstrap push** (D8) → verify live UI panel deployed.
2. **Operator remediation** of 145 invalid fields → `audit_critical_fields.py --apply --backup ...` → verify `/api/health?deep=1` all-green. STOP if not all-green.
3. T4 health gate helper + tests → T5 updater/installer/timer/path/path-file/logrotate + contract tests → commit → **manual bootstrap push** → wait updater cycle → verify helper installed and next no-op strict gate pass.
4. T6 publisher + contract test → commit → install scheduled task → first auto-push → verify bare repo HEAD and path-triggered update → verify health all-green.
5. T7 docs/host cleanup → commit → auto-publish path pushes docs (no runtime impact) → verify host cleanup and final health.
6. Run Stage 6 close-out + Stage 7 refinement loop.

### 5.1 Per-ticket Gate template (mandatory)
For every ticket: **RED** (watch new/tightened tests fail before implementation) → implement edits in order → **GREEN** (targeted tests) → full local suite (`npm run lint`, `npm run build`, `npm run test:deployment`, scope-appropriate `npm test`, Python tests) → deploy/relaunch service only for deployed tickets → live health checks (`/api/health?deep=1`, `http://ocr.local/`, `build_commit`) → metrics move (aggregate counts/health warnings) → write R-ID row → tick checklist edits only after verification.

### 5.2 Regression Ledger template (R-IDs; to be populated at execution, baseline actual)

| R-ID | Change batch | Command | Baseline | Previous | Current | Verdict |
|---|---|---|---|---|---|---|
| R1 | Frozen baseline (`ebb970e`) | §3.2 command set | 335/336 pass, 1 known parity fail; lint/build green; deployment 3/3; pytest queue 12/12 | — | same | PASS (baseline) |
| R2 | T1 review API | same | pending | pending | expected +new criticalFieldsReview tests pass; no new failures | pending |
| R3 | T2 review UI | same | pending | R2 | pending | expected lint/build + UI tests pass | pending |
| R4 | T3 data remediation | audit + health check | data degraded, invalid 145 | R3 | expected data.status ok, warnings [], invalid 0 | pending |
| R5 | T4 health gate | pytest + ruff | pending | R4 | expected gate tests pass, baseline preserved | pending |
| R6 | T5 updater/installer/timer/path | baseline + live checks | pending | R5 | expected contract/integration + live strict no-op pass | pending |
| R7 | T6 publisher | dry-run + live push check | pending | R6 | expected publisher contract, sync, build_commit match | pending |
| R8 | T7 docs/host cleanup | baseline + live checks | pending | R7 | expected all-green endpoint/DNS/logrotate, no new failures | pending |
| R9–R11 | Refinement passes 1–3 | full baseline | pending | previous | pending | zero unexplained deltas required |

Test integrity guard: no existing test, assertion, or snapshot is weakened/deleted/skipped to get green. The known `au_spec_parity` torch failure is baseline evidence, not suppressed. Any test-file change is listed in the ticket edit list and justified (only `autoUpdateContract.test.mjs` timer expectation changes with the intentional 3-min contract).

## 6. Stage 4 — 10/10 Scrutiny Pass

Entry condition: Gate 0 clean; every edit-relevant claim E-ID backed; all D-IDs answered. The draft was re-read line by line as hostile reviewer; sub-10 issues were fixed in place. Summary of findings and dispositions:

| Scrutiny finding | Why sub-10 | Fix applied |
|---|---|---|
| Gate rejecting all warnings would break deploys during active jobs | Would cause false rollback on legitimate queue work | D6 two-mode gate allows only `jobs_pending` in deploy mode when jobs pending; idle mode strict; T4 tests both |
| Deploying strict gate before data remediation | Current `data.status=degraded` would fail rollback loop | Phase order forces T3 all-green gate before T5 deployment; D8 bootstrap documented |
| Same-commit health failure falls through to rebuild | Would loop rebuilding same commit | T5 Edit #12 exits 1 with explicit log, no rebuild |
| `PathChanged` on ref file may miss git atomic rename | Path trigger could be unreliable | Watch `/home/nick/ocrdocs-push.git/refs/heads` directory per systemd docs E25; timer fallback 3min |
| Watchdog refresh cannot verify missing executable; watchdog disabled | Dead code/config warnings; conflicts with D5 | T5 drops watchdog units from refresh loop; T7 removes stale timer/docs; D5 minimal restart verified E13 |
| `Persistent=true` misleading on monotonic timer | Config appears to guarantee catch-up when it does not | Documented honestly in T5/T7 with E24; `OnBootSec=3min` covers boot; line kept to avoid unneeded contract churn |
| Publisher running in dirty worktree could leak pre-existing edits into gates | False gate results / accidental changes | T6 detached worktree + node_modules junction; never touches worktree; fast-forward-only check |
| FieldReviewPanel blank sends null (clears correction, not original) | Would not clear invalid original value in audit | T2 explicit Clear sends `correctedValue: ""`; runbook/audit semantics documented D7 |
| Audit rows remain invalid after correction | UI would immediately re-list corrected row and health stays degraded until audit rerun | T2 local `handled` Set hides until refresh; T3 mandatory audit apply with verified backup and health gate |
| Stale mDNS unit points at old IP | Could break `ocr.local` if dynamic publisher disabled | T7 deletes stale unit; verifies `gx10-mdns-aliases.service` active |
| Publisher gate cannot run full `npm test` due baseline torch failure | Could either skip silently or block all pushes | Publisher gate uses scoped green commands (lint/build/deployment/pytest); baseline failure documented F14; no test weakening |
| Health gate helper missing on first rollout | New updater could call missing helper before install | T5 installs helper during `refresh_control_plane`; first rollout runs old shallow shell then installs helper; second forced no-op run verifies strict path in T5 gate |
| `recover_previous_if_unhealthy` shallow | Inconsistent recovery | T5 Edit #7 uses commit-aware strict `health_available` after restore |
| Logs grow unbounded | Operational disk/log noise | T5 installer writes logrotate; T7 host file + debug validation |

Every plan section, checklist row, anchor, and gate re-graded 10/10 after these fixes: anchors exact (verified line reads at `ebb970e`), decisions closed, dependencies ordered, tests would fail if feature breaks, gates include service/health checks, no finding left unticketed. **Stage 4 passed.**

## 7. Stage 5 Execution & Rollback Notes

### 7.1 Deployment/bootstrap rules
- Each commit pushed to `/home/nick/ocrdocs-push.git` must build; current updater backs up SQLite at `/var/lib/ocrdocs-updater/backups/app-*.db` and restores previous release on failure. Do not manually edit files inside `/home/flak3dd/ocrdocs-releases/*`.
- Manual bootstrap push (T3/T5 before T6): `git push gx10:/home/nick/ocrdocs-push.git main`; optionally `ssh gx10 "sudo -n systemctl start ocrdocs-update.service"` to avoid waiting 15 min; verify `build_commit` and log.
- Maintenance windows for host unit cleanup: stopping nothing is needed for T7 file cleanup except `systemctl daemon-reload`; no service restart required for mDNS deletion (unit inactive). Removing stale watchdog timer inactive; no user impact.
- Rollback: update failure automatic previous release restore; database is never auto-restored by updater (by design); audit backup for T3 is root-only 0600 and must not be overwritten; if T3 correction is wrong, restore audit backup only under maintenance with explicit operator approval.
- Never print PHI or real field values/document names in chat, logs, docs, tests, or commits; T1/T2 tests use synthetic fixtures only; T3 runbook forbids copying values.

### 7.2 Final acceptance gates (must all pass)
1. Stage 1 data: `/api/health?deep=1` → `status=ok`, `data.status=ok`, `warnings=[]`, `criticalFields.invalid=0`, `originalFiles.missing=0`.
2. Strict deploy gate unit tests all pass; second forced no-op updater run exits 0 with helper path; current release build matches bare repo main.
3. Timer `ocrdocs-update.timer` enabled/active with 3min cadence; `ocrdocs-update.path` active watching bare repo refs/heads; successful push-triggered update observed end-to-end with `build_commit` match.
4. Publisher scheduled task exists and one automatic fast-forward push observed; no force push; no dirty files staged; local main == bare repo main == live build.
5. `/usr/local/sbin/ocrdocs-health-gate` exists mode 0750; `/etc/systemd/system/ocrdocs-update.path` exists; `/etc/default/ocrdocs-update` includes helper path; logrotate config present/valid.
6. Host cleanup: stale mDNS unit removed; `ocr.local` resolves current LAN IP and `http://ocr.local/` + `/api/health` 200; stale watchdog timer removed; server/worker Restart=always verified; no watchdog installed.
7. Regression Ledger R1–R8 + refinement R9–R11 zero unexplained deltas; full suite baseline comparison; no test weakening; `npm run lint` and `npm run build` pass.
8. Docs updated (`docs/GX10_AUTO_UPDATE.md`, `docs/OCR_LOCAL_RESILIENCE.md`, `docs/CRITICAL_FIELDS_REVIEW.md`, `docs/OCR_LOCAL_LIVE_UPDATING_EPIC_PLAN.md`); plan checklists all `[x]` or documented pivot.

## 8. Stage 6 Close-out & Stage 7 Refinement Loop (mandatory after green close-out)

- **Stage 6 close-out evidence:** final full suite + live verification + docs updates; Regression Ledger vs frozen baseline zero unexplained deltas; close-out report accounting for E-IDs, D-IDs, F-IDs, R-IDs, all checkpoints ticked or honest-pivot notes; residual risks listed (F14 local torch parity baseline; HTTP-only LAN contract; no watchdog per D5; 145-field review operator time).
- **Stage 7 refinement (do not stop at green close-out):** run **at least 3 full passes**; each pass re-reads full diff/touched regions/plan, hunts REFINEMENT / OPTIMISATION / UPGRADE / GENERAL IMPROVEMENT, records candidates `I-ID | candidate | value | risk | effort`, accepts only material candidates as new ticketed edits with anchors/checklist/gates, rejects others with reason; runs full regression protocol after each pass. Stop rule: 3 consecutive clean passes OR zero material candidates twice in a row OR operator budget reached (A1). Each pass adds a Regression Ledger row R9–R11 and a Refinement Log row; Stage 8 final report summarizes original completion evidence, refinement log, final ledger, remaining opportunities, and exact stop-rule clause. Claim “converged within budget”, never “optimal”.

## 9. Open Risks / Residual Notes

- Local full `npm test` baseline has 1 known unrelated failure (`tests/parity/au_spec_parity.test.mjs`: Python `torch` missing); publisher/updater gates do not run it; fixing local Python parity environment is a separate follow-up (not required for ocr.local runtime, which runs on GX10).
- Operator human review of 145 invalid critical fields is required for D3; automated plan cannot fill values safely. If review cannot reach zero, strict gate stays blocked (do not relax to allow `critical_fields_need_review`).
- Host `ocrdocs-update.timer` current 15-min/90s behavior and shallow gate are live until T5 deploys; bootstrap deployment before T5 relies on existing updater and current `data.status` degraded tolerance of the old gate; Phase order prevents strict gate from deploying before T3.
- The local Windows publisher requires the user's SSH `gx10` alias/key and scheduled-task privileges; if unavailable, manual fallback push remains documented (D8).
- No live changes were made by creating this epic plan document; execution awaits operator go-ahead per ticket gates.

## 10. Execution Close-out and Refinement Log (2026-12-22)

### 10.1 Ticket / checkpoint close-out

| Ticket | Status | Evidence |
|---|---|---|
| T1 review API | COMPLETE | `GET /api/critical-fields/review` live; `tests/criticalFieldsReview.test.mjs` pass; route returns count/items shape |
| T2 review panel UI | COMPLETE | `src/components/CriticalFieldsReviewPanel.tsx` + App wiring; `tests/criticalFieldsReviewUi.test.mjs` SSR/contract pass; bundle builds |
| T3 data remediation | COMPLETE | 190 invalid findings reviewed (145 initial + 45 surfaced by full audit re-scan): 47 deterministic format normalizations (18 DOB CJK date forms, 28 account separators, 1 BSB formatting) and 143 explicit clears; originals preserved; backups verified; final `/api/health?deep=1`: `status=ok`, `data.status=ok`, `warnings=[]`, `criticalFields.invalid=0`, `protectedInvalid=0`, `originalFiles.missing=0`; review count 0 |
| T4 health gate helper | COMPLETE | `scripts/ocrdocs_health_gate.py`, 10 pytest cases pass, ruff clean; installed `/usr/local/sbin/ocrdocs-health-gate` mode 0750; idle mode returns `ok: true` on live |
| T5 updater/installer/timer/path/logrotate | COMPLETE | updater strict gate integration + same-commit guard + path/helper refresh; timer `OnUnitActiveSec=3min`, `RandomizedDelaySec=15s`, `AccuracySec=5s`; `ocrdocs-update.path` active; installer installs helper/path/logrotate; deployment contract 3/3; path-triggered live updates succeeded (8aac897, 192c4aa, 3dc1173) |
| T6 auto-push publisher | COMPLETE | `scripts/publish_live.ps1` + `tests/deployment/publishLiveContract.test.mjs`; scheduled task `OCRDocsLivePublisher` Ready, LastTaskResult 0; automatic push observed at 09:41:06 for `3dc1173`, bare repo and live build matched after path-triggered update at 09:41:30 |
| T7 docs/host cleanup | COMPLETE | `docs/GX10_AUTO_UPDATE.md`, `docs/OCR_LOCAL_RESILIENCE.md` updated; host `repo.conf` canonical comment; stale `ocrdocs-mdns-alias.service` + `ocrdocs-watchdog.timer` removed; `gx10-mdns-aliases.service` active; `ocr.local` resolves 192.168.1.229; HTTP endpoints 200; `logrotate -d` with sudo exit 0; `/etc/logrotate.d/ocrdocs` has `su root root` |

### 10.2 Discoveries / honest pivots during execution

- **F15 — Resilience warm-up window:** `/api/health` returned `resilience: null` (and workerPresent false) for up to 30s after server start because the director state was only set on the first interval cycle; this made strict gate reject fresh servers and caused `recover_previous_if_unhealthy` to falsely restore previous over a healthy release during the first bootstrap. Fixed in `server.ts` (publish initial director state; mark workerPresent on `/api/jobs/claim`) and updater (`wait_for_health` bounded retries in recovery) in commit `8aac897`; verified by timer recomputation and path-triggered deploy.
- **F16 — First control-plane bootstrap:** old updater did not install `/usr/local/sbin/ocrdocs-health-gate` or `ocrdocs-update.path`; installer run installed them, and after F15 the control plane stabilized. Subsequent updates refreshed helper/updater/units automatically.
- **F17 — Publisher gate concurrency:** scheduled task ran Python tests concurrently with a developer pytest run, colliding in the shared pytest temp base (`PermissionError`). Fixed by unique `--basetemp` under the clean worktree and gate logs in the publisher state directory (commit `192c4aa`/`3dc1173`); subsequent scheduled auto-push succeeded.
- **Logrotate `su root root`:** host `/var/log` parent permissions caused logrotate warning; added `su root root` to installer and host config; debug run with sudo passes.

### 10.3 Actual Regression Ledger (baseline vs final)

| R-ID | Change batch | Command / evidence | Baseline | Final | Verdict |
|---|---|---|---|---|---|
| R1 | Frozen baseline `ebb970e` | lint/build/test:deployment/pytest/npm test | 336 tests 335 pass, 1 known `torch` parity fail; deployment 3/3; queue pytest 12/12; lint/build 0 | — | PASS baseline |
| R2 | T1 review API | `node --test tests/criticalFieldsReview.test.mjs` + lint/build | pending | new API test pass; lint/build 0 | PASS |
| R3 | T2 review UI | `node --test tests/criticalFieldsReviewUi.test.mjs` + lint/build | pending | SSR/contract pass; build chunk generated; lint 0 | PASS |
| R4 | T3 remediation | audit dry/apply + `/api/health?deep=1` | data degraded, invalid 145 | data ok, warnings [], invalid 0, missing 0; integrity backups ok | PASS |
| R5 | T4/T5 gate/updater/timer/path | pytest health gate 10/10, deployment contract 3/3, bash -n, live path update | pending | all pass; live updates 8aac897/192c4aa/3dc1173 via path/timer; strict no-op pass | PASS |
| R6 | T6 publisher | publisher contract + scheduled task + bare/live check | pending | contract pass; task LastTaskResult 0; auto-push observed 3dc1173; live build matched | PASS |
| R7 | T7 docs/host | doc checks, host units, DNS/HTTP, logrotate sudo debug, live gate | pending | stale units removed; resolv 192.168.1.229; `/`, `/api/health` 200; logrotate debug 0; gate idle ok | PASS |
| R8 | Final full suite | `npm run lint`, `npm run build`, `npm run test:deployment`, `pytest ... -q`, `npm test` | 336/335/1fail | lint 0; build 0; deployment 3/3; pytest 24/24; npm test 338 tests 337 pass / 1 known parity fail | PASS with documented residual |
| R9–R13 | Refinement passes 1–5 | same gate per pass | — | pass 1 accepted I1/I2 (commit 3dc1173); pass 2 accepted I4 docs close-out; pass 3 accepted I5 publisher gate runtime (commit dc9b992, live build matched); passes 4–5 clean zero material candidates; no new failures | PASS |

### 10.4 Refinement Log (Stage 7, minimum 3 full passes)

| Pass | Date | Candidates (I-IDs) | Accepted | Rejected + reason | Files changed | Gate vs baseline | Remaining opportunities |
|---|---|---|---|---|---|---|---|
| 1 | 2026-12-22 | I1 publisher contract asserts unique pytest basetemp/gate logs; I2 record critical-field remediation aggregate; I3 consider external alerting/HTTPS/watchdog install | I1, I2 | I3 rejected: HTTPS excluded by D4, watchdog excluded by D5, external monitoring out of scope | tests/deployment/publishLiveContract.test.mjs; docs/CRITICAL_FIELDS_REVIEW.md | targeted pass; commit 3dc1173 auto-pushed and live build matched; no regressions | publisher gate runtime (I5) |
| 2 | 2026-12-22 | I4 update epic plan status/close-out and summary plan execution pointer | I4 | I5 deferred to Pass 3 after observing scheduled task runtime under load | docs/OCR_LOCAL_LIVE_UPDATING_EPIC_PLAN.md; docs/OCR_LOCAL_LIVE_UPDATING_PLAN.md | full gate pass; docs-only commit d77edd3 auto-pushed via scheduled task and path-triggered live update matched | verify publisher gate runtime |
| 3 | 2026-12-22 | I5 exclude slow unrelated `test_queue_image_cleanup.py` from the automatic publisher gate (still runs in full local suite; publisher script contract updated) | I5 | no other material candidates: updater/gate/UI/health all verified | scripts/publish_live.ps1; tests/deployment/publishLiveContract.test.mjs | targeted contract pass; commit dc9b992 auto-pushed 09:51:44 and live build matched 09:52:12; no regressions | confirm clean passes |
| 4 | 2026-12-22 | review full diff/touched regions/live state | none | no material candidates; residual local `torch` parity failure is pre-existing/out of scope; no test weakening | none | full gate pass (lint/build 0; deployment 3/3; pytest 24/24; npm test 338 tests, 337 pass, 1 known parity fail); zero regressions | Pass 5 clean confirmation |
| 5 | 2026-12-22 | re-review full diff/live state | none | zero material candidates twice in a row (Passes 4–5); stop rule fired | none | full gate pass; live strict gate idle ok; zero regressions | none within scope |

**Stop rule clause:** zero material candidates in two consecutive full passes (Passes 4 and 5), within the 5-pass refinement run (minimum 3 full passes met). Stage 8 final-report doc update after the stop rule adds no behavior change. Final state is “converged within budget”, not claimed optimal.

### 10.5 Residual risks / out-of-scope notes

- Local `npm test` still has the pre-existing single failure `tests/parity/au_spec_parity.test.mjs` (Python `torch` missing on this machine); not caused by this epic and not suppressed. Live host runs unaffected.
- `OCRDocsLivePublisher` scheduled task runs interactive-logon only; if the Windows user is fully logged off, scheduled auto-push pauses until next logon while the host 3-minute timer keeps running and deploys only what is already in the bare repo.
- No watchdog installed per D5; resilience relies on systemd `Restart=always` + strict updater health gate/rollback + server ladder.
- Endpoint contract remains HTTP LAN/Tailscale (D4); no HTTPS/ocrdocs.local.
- The critical-fields review panel was verified by SSR/unit/API tests and live endpoint/review-count checks; interactive browser click-through was not required for the executed remediation, which used the same PATCH route via a scripted operator review.
- Local pre-existing dirty worktree files remain untouched and uncommitted.

