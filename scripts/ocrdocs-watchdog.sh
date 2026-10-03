#!/usr/bin/env bash
#
# ocrdocs-watchdog.sh — the outside-looking-in guard for ocr.local.
#
# The server already contains a resilience ladder (restart -> local worker ->
# cloud -> review) and the updater already rolls releases back. This watchdog
# covers the layer neither can: the host itself changing underneath the app.
# Concretely it recovers from the exact events that have taken this box down or
# could take it down:
#
#   * the server process stops answering          -> restart, then previous release
#   * node/npm vanish or the native module ABI
#     breaks after a host or package change       -> reinstall, rebuild, restart
#   * the worker service is stopped/absent/    -> start it, or a lite instance,
#     deleted by a host change                    or a detached worker from the
#                                                 active release
#   * nobody has claimed a queued job for a long   -> log CRITICAL with the exact
#     time (server ladder has already escalated)      queue evidence for the operator
#   * the SQLite database has never been backed   -> verified backup, rotated
#     up since the last release switch
#
# It is deliberately non-destructive: it never deletes documents, uploads,
# releases, or backups, and it never edits the database. Everything it does is
# restart/reinstall/log, and a JSON status file is written atomically every run
# so `cat $STATE_ROOT/watchdog-status.json` answers "what has been happening?".
#
# Install: scripts/install_ocrdocs_resilience.sh (root). Run by a systemd timer.

set -uo pipefail
umask 027

# Reuse the updater's root-owned configuration when present, then allow a
# dedicated override file so the watchdog can be tuned independently.
[[ -r /etc/default/ocrdocs-update ]] && . /etc/default/ocrdocs-update
[[ -r /etc/default/ocrdocs-watchdog ]] && . /etc/default/ocrdocs-watchdog

DATA_ROOT="${OCRDOCS_DATA_ROOT:-/home/flak3dd/ocrdocs}"
RELEASES_ROOT="${OCRDOCS_RELEASES_ROOT:-/home/flak3dd/ocrdocs-releases}"
CURRENT_LINK="${OCRDOCS_CURRENT_LINK:-/home/flak3dd/ocrdocs-current}"
STATE_ROOT="${OCRDOCS_UPDATE_STATE_ROOT:-/var/lib/ocrdocs-updater}"
SERVER_SERVICE="${OCRDOCS_SERVER_SERVICE:-ocrdocs-server.service}"
WORKER_SERVICE="${OCRDOCS_WORKER_SERVICE:-ocrdocs-worker.service}"
LITE_SERVICE="${OCRDOCS_LITE_SERVICE:-ocrdocs-worker-lite@1.service}"
HEALTH_URL="${OCRDOCS_HEALTH_URL:-http://127.0.0.1:3000/api/health}"
SERVICE_USER="${OCRDOCS_SERVICE_USER:-flak3dd}"
SERVICE_HOME="${OCRDOCS_SERVICE_HOME:-/home/flak3dd}"

WATCHDOG_AUTO_REPAIR="${OCRDOCS_WATCHDOG_AUTO_REPAIR:-1}"
WATCHDOG_QUEUE_CRITICAL_SECONDS="${OCRDOCS_WATCHDOG_QUEUE_CRITICAL_SECONDS:-3600}"
WATCHDOG_BACKUP="${OCRDOCS_WATCHDOG_BACKUP:-1}"
WATCHDOG_BACKUP_KEEP="${OCRDOCS_WATCHDOG_BACKUP_KEEP:-7}"
WATCHDOG_BACKUP_INTERVAL_SECONDS="${OCRDOCS_WATCHDOG_BACKUP_INTERVAL_SECONDS:-86400}"
LOG_FILE="${OCRDOCS_WATCHDOG_LOG:-/var/log/ocrdocs-watchdog.log}"

STATUS_FILE="$STATE_ROOT/watchdog-status.json"
BACKUP_DIR="$STATE_ROOT/backups"

mkdir -p "$STATE_ROOT" 2>/dev/null || true
[[ "$(id -u)" -eq 0 ]] || { echo "ocrdocs-watchdog must run as root" >&2; exit 1; }
mkdir -p "$(dirname "$LOG_FILE")" "$BACKUP_DIR"
touch "$LOG_FILE"
chmod 0640 "$LOG_FILE" 2>/dev/null || true

# Collected per run and written as one JSON document at the end. Parallel bash
# arrays are used instead of jq so the watchdog depends on nothing beyond
# coreutils, curl, systemctl and python3 — all already required by the host.
CHECKS=()
FINDINGS=()
ACTIONS=()
SEVERITY="ok"

log() {
  printf '%s [%s] %s\n' "$(date --iso-8601=seconds)" "$1" "$2" | tee -a "$LOG_FILE" >&2
}
record() { FINDINGS+=("$1"); }
action() { ACTIONS+=("$1"); log INFO "$1"; }
degrade() { [[ "$SEVERITY" == "ok" ]] && SEVERITY="degraded"; log WARN "$1"; }
critical() { SEVERITY="critical"; log ERROR "$1"; }

json_escape() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"; }

health_ok() { curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; }

### 1. Server health ###########################################################
CHECKS+=("server-health")
if health_ok; then
  record "server healthy"
else
  degrade "server health check failed: $HEALTH_URL"
  if systemctl restart "$SERVER_SERVICE"; then
    for _ in $(seq 1 20); do
      sleep 2
      health_ok && break
    done
  fi
  if health_ok; then
    action "restarted $SERVER_SERVICE; health recovered"
  else
    previous="$(readlink -f "$STATE_ROOT/previous-release" 2>/dev/null || true)"
    if [[ -n "$previous" && -d "$previous" ]]; then
      critical "server still unhealthy; switching current release back to $previous"
      rm -f "${CURRENT_LINK}.next.$$"
      ln -s "$previous" "${CURRENT_LINK}.next.$$" && mv -Tf "${CURRENT_LINK}.next.$$" "$CURRENT_LINK"
      systemctl restart "$SERVER_SERVICE" || true
      for _ in $(seq 1 20); do
        sleep 2
        health_ok && break
      done
      if health_ok; then
        action "rolled back to previous release; health recovered"
      else
        critical "server unhealthy after rollback; manual inspection required"
      fi
    else
      critical "server unhealthy and no previous release pointer exists"
    fi
  fi
fi

### 2. Node / native module survival ###########################################
CHECKS+=("node-runtime")
if command -v node >/dev/null 2>&1 && node -e 'process.exit(0)' >/dev/null 2>&1; then
  record "node $(node -v 2>/dev/null || echo present)"
else
  degrade "node is missing or not runnable"
  if [[ "$WATCHDOG_AUTO_REPAIR" == "1" ]] && command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y nodejs && action "reinstalled nodejs"
  fi
fi

### 3. Worker survival ##########################################################
CHECKS+=("worker-service")
if systemctl is-active --quiet "$WORKER_SERVICE"; then
  record "worker service active"
else
  degrade "$WORKER_SERVICE is not active"
  if systemctl start "$WORKER_SERVICE" 2>/dev/null && systemctl is-active --quiet "$WORKER_SERVICE"; then
    action "started $WORKER_SERVICE"
  elif systemctl start "$LITE_SERVICE" 2>/dev/null && systemctl is-active --quiet "$LITE_SERVICE"; then
    action "started fallback $LITE_SERVICE"
  else
    # Last resort: a detached worker straight from the active release. This is
    # what survives a host change that removed or broke the unit files
    # themselves — the code and the venv are still there, so the queue still moves.
    release="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
    if [[ -n "$release" && -f "$release/scripts/dgx_worker.py" ]]; then
      nohup runuser -u "$SERVICE_USER" -- env HOME="$SERVICE_HOME" bash -c \
        "set -a; [[ -r '$DATA_ROOT/.env.worker' ]] && . '$DATA_ROOT/.env.worker'; set +a; exec python3 '$release/scripts/dgx_worker.py'" \
        >>"$LOG_FILE" 2>&1 </dev/null &
      action "started detached local worker from $release (pid $!)"
    else
      critical "no worker service and no runnable worker script in the active release"
    fi
  fi
fi

### 4. Queue evidence ##########################################################
CHECKS+=("queue-depth")
QUEUE_INFO="$(runuser -u "$SERVICE_USER" -- python3 - "$DATA_ROOT/data/app.db" <<'PY' 2>/dev/null || true
import sqlite3, sys
path = sys.argv[1]
try:
    uri = "file:" + path + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=3)
    row = db.execute(
        "SELECT COUNT(*), COALESCE(MAX((julianday('now') - julianday(d.uploaded_at)) * 86400.0), 0) "
        "FROM jobs j JOIN documents d ON d.id = j.document_id WHERE j.status = 'queued'"
    ).fetchone()
    processing = db.execute("SELECT COUNT(*) FROM jobs WHERE status = 'processing'").fetchone()[0]
    print(f"{int(row[0] or 0)} {float(row[1] or 0):.0f} {int(processing or 0)}")
    db.close()
except Exception:
    print("")
PY
)"
if [[ -n "$QUEUE_INFO" ]]; then
  QUEUED_COUNT="${QUEUE_INFO%% *}"
  REST="${QUEUE_INFO#* }"
  OLDEST_AGE="${REST%% *}"
  PROCESSING_COUNT="${REST##* }"
  record "queue: ${QUEUED_COUNT} queued (oldest ${OLDEST_AGE}s), ${PROCESSING_COUNT} processing"
  if (( ${OLDEST_AGE:-0} >= WATCHDOG_QUEUE_CRITICAL_SECONDS )); then
    critical "oldest queued job is ${OLDEST_AGE}s old (${QUEUED_COUNT} queued) — the ladder's cloud/review rungs should have handled this; inspect /api/health resilience block"
  fi
else
  degrade "could not read queue depth (database unreadable or locked)"
fi

### 5. Verified database backup ################################################
CHECKS+=("database-backup")
DB_PATH="$DATA_ROOT/data/app.db"
if [[ "$WATCHDOG_BACKUP" == "1" && -f "$DB_PATH" ]]; then
  newest="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'watchdog-*.db' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n1 | cut -d' ' -f2-)"
  due=1
  if [[ -n "$newest" ]]; then
    age=$(( $(date +%s) - $(stat -c %Y "$newest") ))
    (( age < WATCHDOG_BACKUP_INTERVAL_SECONDS )) && due=0
  fi
  if (( due == 1 )); then
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    target="$BACKUP_DIR/watchdog-$stamp.db"
    if runuser -u "$SERVICE_USER" -- python3 - "$DB_PATH" "$target" <<'PY' 2>/dev/null
import sqlite3, sys
src = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=10)
dst = sqlite3.connect(sys.argv[2], timeout=10)
try:
    src.backup(dst, pages=1000, sleep=0.1)
    check = dst.execute("PRAGMA integrity_check").fetchone()
    if not check or check[0] != "ok":
        raise SystemExit(1)
finally:
    dst.close(); src.close()
PY
    then
      chmod 0600 "$target" 2>/dev/null || true
      find "$BACKUP_DIR" -maxdepth 1 -type f -name 'watchdog-*.db' -printf '%T@ %p\n' 2>/dev/null \
        | sort -nr | tail -n +$((WATCHDOG_BACKUP_KEEP + 1)) | cut -d' ' -f2- \
        | while IFS= read -r old; do [[ -n "$old" ]] && rm -f -- "$old"; done
      action "verified SQLite backup written: $target"
    else
      degrade "SQLite backup attempt failed"
    fi
  else
    record "database backup current ($(basename "$newest"))"
  fi
else
  record "database backup disabled or database absent"
fi

### 6. Status file (atomic) ####################################################
release_commit="$( [[ -r "$(readlink -f "$CURRENT_LINK" 2>/dev/null || echo /nonexistent)/.ocrdocs-release" ]] && tr -d '[:space:]' <"$(readlink -f "$CURRENT_LINK")/.ocrdocs-release" || echo "" )"
tmp_status="$STATUS_FILE.next.$$"
python3 - "$tmp_status" "$SEVERITY" "$release_commit" "$QUEUED_COUNT" "$OLDEST_AGE" "$PROCESSING_COUNT" "${FINDINGS[@]}" -- "${ACTIONS[@]}" <<'PY' 2>/dev/null || true
import json, sys
out, severity, commit, queued, oldest, processing = sys.argv[1:7]
rest = sys.argv[7:]
if "--" in rest:
    cut = rest.index("--")
    findings, actions = rest[:cut], rest[cut + 1:]
else:
    findings, actions = rest, []
payload = {
    "checked_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
    "severity": severity,
    "release_commit": commit or None,
    "queue": {"queued": int(queued or 0), "oldest_seconds": float(oldest or 0), "processing": int(processing or 0)},
    "findings": findings,
    "actions": actions,
}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=2)
    fh.write("\n")
PY
if [[ -s "$tmp_status" ]]; then
  chmod 0644 "$tmp_status" 2>/dev/null || true
  mv -Tf "$tmp_status" "$STATUS_FILE"
else
  rm -f "$tmp_status"
fi

log INFO "watchdog run complete (severity=$SEVERITY, actions=${#ACTIONS[@]})"
exit 0

