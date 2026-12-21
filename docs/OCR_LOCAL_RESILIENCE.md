# ocr.local resilience — the multi-layer fallback system

`ocr.local` is served from the GX10 (systemd app + worker on the same host, with
an auto-update release manager). This document describes the layers that make it
survive the host changing underneath it — and what each layer actually
guarantees. It exists because these are not hypothetical:

* `scripts/gx10_deploy.sh` documents a real incident where **node was removed
  from the host** and the live server survived only because it was still in
  memory;
* the OCR vision services (Paddle-VL / Qwen / Chandra) have been down for days
  while memory was held by other work, and the pipeline had to degrade to
  Tesseract — correctly, but invisibly;
* STATE.md (2026-09-24) measured the failure this system is built to kill:
  **a document uploaded through the UI was never extracted** — it sat at
  `status: queued` because no worker process existed to claim it and nothing
  escalated.

## The invariant

> No uploaded document is ever silently stuck. Every job is either claimed by a
> worker, escalated to a stronger fallback, or parked in a visible, reviewable
> `needs_review` state. No change to the GX10 — reimage, rename, package
> removal, GPU/model loss, service deletion — can leave the app with no way to
> make progress.

## The ladder (server side)

| Rung | Trigger | What happens | Where |
|------|---------|--------------|-------|
| 0 | Upload of a PDF with a text layer | Native `pdf-parse` extraction runs immediately on the request thread | `server.ts` upload handler |
| 1 | Worker polling normally | The full GPU worker claims jobs from the shared queue (`GET /api/jobs/claim`) | `scripts/dgx_worker.py` |
| 2 | No worker poll for `OCRDOCS_WORKER_SILENCE_SECONDS` (default 90s) and queued jobs exist | **ensure-worker**: systemd restart of `ocrdocs-worker.service` → else start one `ocrdocs-worker-lite@1` → else the server spawns a detached local worker from the active release | `server/services/ocrFallbackDirector.ts` + executors in `server.ts` |
| 3 | Still no worker and a job is older than `OCRDOCS_LOCAL_FALLBACK_AFTER_SECONDS` (default 20s), with the local fallback enabled | **local-ocr**: `scripts/local_ocr_fallback.py` claims the queued job and resolves it with local Tesseract/pdfium or text extraction (no GPU, no cloud, no model download) and posts the result back; a single upload while no worker has polled also kicks this after a 4s grace period | same + `scripts/local_ocr_fallback.py` |
| 4 | Still no worker, and a job is older than `OCRDOCS_RESCUE_CLOUD_AFTER_SECONDS` (default 600s), and cloud is configured | **cloud-rescue**: `scripts/cloud_rescue.py` parses the original with LlamaCloud and posts the result back as a normal worker result | same |
| 5 | A job reaches `OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS` (default 1800s) | **mark-review**: the job is failed with an explicit reason and the document becomes `needs_review` — terminal, visible, reviewable. The file stays on disk and can be reprocessed later | same |

Every rung is protected by a **circuit breaker**: after
`OCRDOCS_RESCUE_BREAKER_THRESHOLD` consecutive failures (default 3) the rung
opens for `OCRDOCS_RESCUE_BREAKER_COOLDOWN_SECONDS` (default 600s), then allows
one probe (half-open). A broken fallback is skipped and reported, never retried
in a hot loop.

The ladder only runs inside `startServer()`, on an **unref'd** interval, so
importing the app in tests can never leave a background actor behind.

## The ladder (worker side)

| Failure | Fallback | Where |
|---------|----------|-------|
| The server URL no longer resolves (host renamed, IP changed, mDNS alias gone) | `OCRDOCS_SERVER_URLS` is a priority list; the worker fails over between candidates, treats 5xx as "try the next" and 4xx as a real answer, and is sticky to whichever answered last | `parse_server_urls`, `request_with_failover` |
| The server restarts mid-upload of a finished result | The result is written to the **spool** (`OCRDOCS_WORKER_SPOOL_DIR`) *before* the POST is attempted; `flush_spool()` replays it before the next claim. The result endpoint is idempotent, so replay is a no-op when it already landed | `spool_result`, `flush_spool` |
| Crash mid-write | Spool writes are temp-file + rename, so a partial JSON file can never make a job unsendable | `spool_result` |
| Operator needs to see worker state | `worker-heartbeat.json` (host, pid, server list, spool backlog, current state) is written every loop | `write_heartbeat` |
| All GPU engines are missing/broken | The engine chain already degrades (Tesseract-only path); a `run_pass_ocr` fallback runs plain local Tesseract when the hybrid reader fails/times out or is unavailable; a lite worker needs no GPU at all | `scripts/ocr_spark_engine.py` |
| The GPU worker process/unit is gone and cannot be restarted | `scripts/local_ocr_fallback.py` claims queued jobs directly over the worker API and resolves them with only local Tesseract / pdftoppm / pypdfium2 / stdlib text parsers | `server.ts` (`runLocalOcrFallback`) + `scripts/local_ocr_fallback.py` |

## The host layer (systemd + updater; watchdog optional/deferred)

In the current operator-approved minimal configuration, resilience is systemd
`Restart=always` on the server/worker plus the updater's atomic release switch,
strict health gate, and automatic rollback. The watchdog script/installer files
remain in the repository as an optional layer but are **not installed/enabled**
(no `ocrdocs-watchdog.timer`, no `/usr/local/sbin/ocrdocs-watchdog`).

| Failure | Handler |
|---------|---------|
| Server process dies | systemd `Restart=always` (`RestartSec=3`) |
| Server release unhealthy after switch | Updater strict health gate restores previous release and restarts server |
| Worker process dies | systemd `Restart=always` (`RestartSec=5`); server resilience ladder also restarts/starts worker or local fallback |
| Queued job stuck | Server resilience ladder (ensure-worker → local-ocr → cloud-rescue → mark-review); health `resilience` block reports steering |
| Bad code release | Updater builds in isolated builder, verifies SQLite backup, switches atomically, strict health-gates, rolls back on failure |
| Host reboot | `WantedBy=multi-user.target` units; updater timer uses `OnBootSec=3min` and `OnUnitActiveSec=3min` (note `Persistent=true` is inert for monotonic timers) |
| Daily watchdog backup | Deferred with watchdog; updater still creates a verified pre-switch SQLite backup and retains recent backups |

The optional watchdog (if installed later with explicit approval) never deletes
documents, uploads, releases or backups, and never edits the database.

## Configuration

All of these have safe defaults; see `.env.example` for the annotated list.

| Variable | Default | Meaning |
|----------|---------|---------|
| `OCRDOCS_RESILIENCE_ENABLED` | `true` | Master switch for the server ladder |
| `OCRDOCS_RESCUE_POLL_SECONDS` | `30` | Ladder evaluation interval |
| `OCRDOCS_WORKER_SILENCE_SECONDS` | `90` | No claim poll for this long ⇒ worker absent |
| `OCRDOCS_LOCAL_FALLBACK_ENABLED` | `true` | Enable the local Tesseract/CLI fallback rung |
| `OCRDOCS_LOCAL_FALLBACK_AFTER_SECONDS` | `20` | Job age before the local fallback rung may claim it |
| `OCRDOCS_LOCAL_OCR_PYTHON` | auto (host venvs, else `OCRDOCS_PYTHON`) | Interpreter for the local fallback script |
| `OCRDOCS_TESSERACT` | auto (`PATH`, common install dirs) | Explicit Tesseract binary for the fallback |
| `OCRDOCS_RESCUE_CLOUD_AFTER_SECONDS` | `600` | Job age before the cloud rung may act |
| `OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS` | `1800` | Job age before it becomes `needs_review` |
| `OCRDOCS_RESCUE_MAX_JOBS_PER_CYCLE` | `3` | Cap on cloud/review actions per cycle |
| `OCRDOCS_RESCUE_BREAKER_THRESHOLD` / `..._COOLDOWN_SECONDS` | `3` / `600` | Circuit breaker |
| `OCRDOCS_LOCAL_WORKER_ENABLED` | `true` | Allow detached local worker spawn |
| `OCRDOCS_PYTHON` | `python3` (POSIX) / `python` (Win) | Interpreter for worker/cloud bridge |
| `OCRDOCS_CLOUD_RESCUE_CMD` | unset | Explicit rescue command; `{job} {file} {server} {token}` are substituted and shell-quoted. When unset, `scripts/cloud_rescue.py` is used only if `LLAMA_CLOUD_API_KEY` is set **and** `OCRDOCS_LLAMAPARSE=full` |
| `OCRDOCS_SERVER_URLS` | unset | Worker-side candidate servers (comma/space/semicolon separated); `OCRDOCS_SERVER_URL` still works alone |
| `OCRDOCS_WORKER_SPOOL_DIR` | `<download dir>/spool` | Durable result spool |
| `OCRDOCS_WORKER_HEARTBEAT` | `<download dir>/worker-heartbeat.json` | Worker liveness file |

Watchdog settings live in `/etc/default/ocrdocs-watchdog` (`AUTO_REPAIR`,
`QUEUE_CRITICAL_SECONDS`, `BACKUP`, `BACKUP_KEEP`, `BACKUP_INTERVAL_SECONDS`)
only when the optional watchdog layer is installed (not installed in the
current minimal systemd-restart configuration).

## Install / verify

```bash
# Release updater (canonical; installs health gate + timer + path trigger):
sudo bash scripts/install_ocrdocs_auto_update.sh
# Optional watchdog layer (deferred per operator decision; requires approval):
# sudo bash scripts/install_ocrdocs_resilience.sh
```

Verification:

```bash
curl -s http://127.0.0.1:3000/api/health | python3 -m json.tool   # status/data.status/warnings + resilience block
systemctl list-timers ocrdocs-update.timer
systemctl is-active ocrdocs-update.path
journalctl -u ocrdocs-server.service | grep RESILIENCE
cat /mnt/nvme/ocrdocs_worker/worker-heartbeat.json                # worker state + spool backlog
```

The `resilience` block in `/api/health` reports `enabled`, `workerPresent`,
`workerPollAgeSeconds`, `queuedJobs`, per-rung `tiers` (attempts/successes/
failures/openedAtMs), `escalations`, and the `lastActions` taken. `workerPresent`
false with jobs queued means the ladder is actively steering.

## Tests

```bash
node --test tests/fallbackDirector.test.mjs              # ladder logic including local-ocr rung
python -m pytest tests/python/test_worker_resilience.py  # worker-transport
python -m pytest tests/python/test_local_ocr_fallback.py # local Tesseract/CLI fallback
node --test tests/dgxJobEndpoints.test.mjs tests/jobLeaseAndHardening.test.mjs tests/reviewEndpoints.test.mjs
```

The ladder tests prove the four invariants that matter: no steering when the
worker is healthy; escalation when it is silent; the cloud rung only past its
threshold and only when configured; and the terminal guarantee — a job past the
review ceiling always receives an action, so it can never sit in the queue
forever. The Python tests prove spool-and-replay with an injected sender, so the
one path that matters during a server outage is verified without a server.

## Upload native-text path

`POST /api/documents` probes native text for PDFs and plain-text formats
(`.txt/.xml/.json`) locally. For PDFs, pdf-parse v2 prefixes every page with a
`-- N of M --` marker, so a scanned PDF with no text layer still returns a
non-empty string. The upload handler strips those markers and requires real
alphanumeric content before treating a PDF as extracted. A PDF with no usable
native text is **not** marked failed: its job is returned to `queued` so the
worker or the local Tesseract fallback claims it normally.

## Verified end-to-end upload + local fallback (2026-12-21)

Measured on a real synthetic fixture (a text PDF, a raster-only "scanned" PDF
and a PNG form) through the live GX10 endpoint on build `7dcf7b3`:

- native-text PDF: `POST /api/documents` -> **201**, job completed immediately,
  engine `native-pdf-text`, 6 fields filled (including BSB/name);
- raster-only PDF (no text layer): `POST /api/documents` -> **202**, job stays
  `queued`/`uploaded` (no longer marked failed), worker claims it and completes
  with engine `Tesseract`, 8 fields filled;
- PNG image: **202**, worker claims and completes with engine `Tesseract`,
  8 fields filled;
- **worker stopped**: PNG upload on the quiet queue was claimed by the local
  fallback 6 s after upload, engine `local-tesseract-fallback`, 8 fields filled
  (same test in an isolated production server with no worker: PNG and scanned
  PDF both resolved by `local-tesseract-fallback`, native PDF stayed
  `native-pdf-text`). The live `/api/health` resilience block reports all four
  tiers: `ensure-worker`, `local-ocr`, `cloud-rescue`, `mark-review`.

## Honest limits

* The local fallback is Tesseract/text extraction only: handwriting and
  low-quality photos still get the quality ceiling of local Tesseract, not the
  GPU/VLM engines. It resolves the queue and validates fields through the same
  server-side matcher, but it does not claim GPU accuracy.
* `DGX_WORKER_TOKEN` must be configured for the fallback to authenticate to the
  worker endpoints (the same secret the real worker uses; it is inherited by
  the child environment, never passed in argv).
* The cloud rung needs credentials (`LLAMA_CLOUD_API_KEY` + `OCRDOCS_LLAMAPARSE=full`)
  or an explicit `OCRDOCS_CLOUD_RESCUE_CMD`. Without them that rung reports
  itself unconfigured and jobs go straight to review at the ceiling — by design,
  rather than pretending a rescue exists.
* GPU-tier engines remain host-dependent; the ladder guarantees the *queue moves*
  (Tesseract/lite/cloud), not that every engine is available.
* `needs_review` is a parking state, not a failure: the original file is intact
  and the document can be reprocessed once a worker is healthy again.


## Requeueing failed documents

`scripts/requeue_failed_docs.py` walks `/api/documents`, picks every document
in a chosen status (default `failed`), and POSTs the existing
`/api/documents/:id/reprocess` endpoint for each one at a paced rate. It has
a `--dry-run` mode, a `--limit` for canary batches, and reports
queued/conflict/missing/error counts. Use it after the engines change, not
blindly: measure the re-yield on a small stratified batch first (25 per MIME
type is enough), because documents whose originals are photos or
non-document images fail again identically — the ladder cannot rescue what
the engines cannot read. The 2026-10-03 stratified validation of the 5,081
failed corpus measured ~8% re-yield (rtf 3/3, docx 0/15, pdf 1/25, images
2-3/25), so no bulk requeue was run; the tool stays ready for the next
engine upgrade.

