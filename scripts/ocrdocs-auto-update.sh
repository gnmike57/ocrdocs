#!/usr/bin/env bash
#
# ocrdocs-auto-update.sh — safe, automatic GX10 application updates.
#
# This script is installed as a root-owned systemd oneshot by
# scripts/install_ocrdocs_auto_update.sh.  It intentionally updates code in
# immutable, versioned release directories and switches the current symlink
# only after a fresh locked dependency install and production build succeed.
# Runtime data, secrets, the SQLite database, uploaded files, and the worker
# environment never live in a release directory.
#
# The updater is fail-safe:
#   * a lock prevents overlapping runs;
#   * a failed fetch/build never changes the current release;
#   * a failed server health check atomically restores the previous release;
#   * the worker is restarted only after its active-job queue has drained.
#
set -Eeuo pipefail
umask 027

# Defaults may be overridden by the root-owned /etc/default/ocrdocs-update.
REPO_URL="${OCRDOCS_UPDATE_REPO:-/home/nick/ocrdocs-push.git}"
BRANCH="${OCRDOCS_UPDATE_BRANCH:-main}"
DATA_ROOT="${OCRDOCS_DATA_ROOT:-/home/flak3dd/ocrdocs}"
RELEASES_ROOT="${OCRDOCS_RELEASES_ROOT:-/home/flak3dd/ocrdocs-releases}"
CURRENT_LINK="${OCRDOCS_CURRENT_LINK:-/home/flak3dd/ocrdocs-current}"
SOURCE_ROOT="${OCRDOCS_UPDATE_SOURCE_ROOT:-/home/flak3dd/ocrdocs-update-source}"
STATE_ROOT="${OCRDOCS_UPDATE_STATE_ROOT:-/var/lib/ocrdocs-updater}"
SERVICE_USER="${OCRDOCS_SERVICE_USER:-flak3dd}"
SERVICE_HOME="${OCRDOCS_SERVICE_HOME:-/home/flak3dd}"
BUILD_USER="${OCRDOCS_BUILD_USER:-nobody}"
BUILD_HOME="${OCRDOCS_BUILD_HOME:-/tmp/ocrdocs-builder-home}"
BUILD_ROOT="${OCRDOCS_BUILD_ROOT:-/tmp/ocrdocs-builds}"
SERVER_SERVICE="${OCRDOCS_SERVER_SERVICE:-ocrdocs-server.service}"
WORKER_SERVICE="${OCRDOCS_WORKER_SERVICE:-ocrdocs-worker.service}"
HEALTH_URL="${OCRDOCS_HEALTH_URL:-http://127.0.0.1:3000/api/health}"
KEEP_RELEASES="${OCRDOCS_KEEP_RELEASES:-3}"
HEALTH_RETRIES="${OCRDOCS_HEALTH_RETRIES:-45}"
HEALTH_INTERVAL_SECONDS="${OCRDOCS_HEALTH_INTERVAL_SECONDS:-2}"
WORKER_DRAIN_RETRIES="${OCRDOCS_WORKER_DRAIN_RETRIES:-40}"
WORKER_DRAIN_INTERVAL_SECONDS="${OCRDOCS_WORKER_DRAIN_INTERVAL_SECONDS:-15}"
LOG_FILE="${OCRDOCS_UPDATE_LOG:-/var/log/ocrdocs-auto-update.log}"
LOCK_FILE="${OCRDOCS_UPDATE_LOCK:-/run/lock/ocrdocs-auto-update.lock}"
HEALTH_GATE_SCRIPT="${OCRDOCS_HEALTH_GATE_SCRIPT:-/usr/local/sbin/ocrdocs-health-gate}"

if [[ -r /etc/default/ocrdocs-update ]]; then
  # This file is installed root-owned by the installer.
  # shellcheck disable=SC1091
  source /etc/default/ocrdocs-update
fi

PREVIOUS_LINK="${OCRDOCS_PREVIOUS_LINK:-$STATE_ROOT/previous-release}"
LAST_GOOD_LINK="${OCRDOCS_LAST_GOOD_LINK:-$STATE_ROOT/last-good-release}"
BACKUP_ROOT="${OCRDOCS_BACKUP_ROOT:-$STATE_ROOT/backups}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "ocrdocs-auto-update must run as root" >&2
  exit 1
fi

mkdir -p "$(dirname "$LOG_FILE")" "$STATE_ROOT" "$RELEASES_ROOT"
touch "$LOG_FILE"
chmod 0640 "$LOG_FILE"

log() {
  local level="$1"
  shift
  local line
  line="$(date --iso-8601=seconds) [$level] $*"
  printf '%s\n' "$line" | tee -a "$LOG_FILE" >&2
}

fail() {
  log ERROR "$*"
  exit 1
}

# Failure ledger + per-stage progress for the updater (root-owned, 0600).
# Fixed labels only: a stale current-run.json from a killed process is
# distinguishable from a recorded failure without logging raw output/PHI.
RUN_STARTED_AT="$(date --iso-8601=seconds)"
CURRENT_STAGE="preflight"
COMMIT=""
BUILD_DIR=""
SWITCHED=0
PREVIOUS_TARGET=""

set_stage() {
  local candidate="$1"
  case "$candidate" in
    preflight|fetch|build|backup|switch|health|worker|control-plane) ;;
    *) return 0 ;;
  esac
  CURRENT_STAGE="$candidate"
  local tmp="$STATE_ROOT/current-run.json.tmp.$$"
  if python3 - "$tmp" "$$" "$RUN_STARTED_AT" "$CURRENT_STAGE" <<'PY' 2>/dev/null
import json
import os
import sys

path, pid, started_at, stage = sys.argv[1:5]
with open(path, "w", encoding="utf-8") as handle:
    json.dump({"pid": int(pid), "startedAt": started_at, "stage": stage}, handle, sort_keys=True)
    handle.write("\n")
os.chmod(path, 0o600)
PY
  then
    chown root:root "$tmp" 2>/dev/null || true
    mv -Tf -- "$tmp" "$STATE_ROOT/current-run.json" 2>/dev/null || rm -f -- "$tmp" 2>/dev/null || true
  else
    rm -f -- "$tmp" 2>/dev/null || true
  fi
}

write_failure() {
  local exit_code="$1"
  local commit="${COMMIT:-}"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || commit=""
  local target="$STATE_ROOT/last-failure.json"
  local tmp="${target}.tmp.$$"
  if python3 - "$tmp" "$(date --iso-8601=seconds)" "$RUN_STARTED_AT" "$commit" "$CURRENT_STAGE" "$exit_code" <<'PY' 2>/dev/null
import json
import os
import sys

path, at, started_at, commit, stage, exit_code = sys.argv[1:7]
with open(path, "w", encoding="utf-8") as handle:
    json.dump(
        {
            "at": at,
            "runStartedAt": started_at,
            "commit": commit,
            "stage": stage,
            "exitCode": int(exit_code),
        },
        handle,
        sort_keys=True,
    )
    handle.write("\n")
os.chmod(path, 0o600)
PY
  then
    chown root:root "$tmp" 2>/dev/null || true
    mv -Tf -- "$tmp" "$target" 2>/dev/null || rm -f -- "$tmp" 2>/dev/null || true
  else
    rm -f -- "$tmp" 2>/dev/null || true
  fi
}

on_exit() {
  local status=$?
  if [[ "$status" -ne 0 ]]; then
    write_failure "$status" || true
  else
    rm -f -- "$STATE_ROOT/last-failure.json" "$STATE_ROOT/current-run.json" 2>/dev/null || true
  fi
  if [[ -n "$BUILD_DIR" && -d "$BUILD_DIR" ]]; then
    rm -rf -- "$BUILD_DIR"
  fi
  if [[ "$status" -ne 0 && "$SWITCHED" -eq 1 && -n "$PREVIOUS_TARGET" && -d "$PREVIOUS_TARGET" ]]; then
    log ERROR "update failed after switching; restoring previous release ${PREVIOUS_TARGET}"
    atomic_link "$PREVIOUS_TARGET" || true
    systemctl restart "$SERVER_SERVICE" || true
    if systemctl is-active --quiet "$WORKER_SERVICE"; then
      systemctl restart "$WORKER_SERVICE" || true
    fi
  fi
  exit "$status"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

for command_name in curl flock git npm node python3 runuser systemctl systemd-analyze tar install; do
  require_command "$command_name"
done

[[ -d "$DATA_ROOT" ]] || fail "runtime data root does not exist: $DATA_ROOT"
[[ -r "$DATA_ROOT/.env" ]] || fail "runtime environment file is missing: $DATA_ROOT/.env"
[[ -r "$DATA_ROOT/.env.worker" ]] || fail "worker environment file is missing: $DATA_ROOT/.env.worker"
id "$SERVICE_USER" >/dev/null 2>&1 || fail "service user does not exist: $SERVICE_USER"
id "$BUILD_USER" >/dev/null 2>&1 || fail "build user does not exist: $BUILD_USER"
[[ "$BUILD_USER" != "root" && "$BUILD_USER" != "$SERVICE_USER" ]] || fail "build user must be isolated from the service and root accounts"
BUILD_GROUP="$(id -gn "$BUILD_USER")"
git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || fail "invalid update branch: $BRANCH"
trap on_exit EXIT

# Code and updater state are root-owned. Only the service account can read the
# persistent data tree; the isolated builder cannot read that tree at all.
install -d -m 0750 -o root -g root "$RELEASES_ROOT" "$SOURCE_ROOT" "$STATE_ROOT"
install -d -m 0700 -o root -g root "$BACKUP_ROOT"
install -d -m 0711 -o root -g root "$BUILD_ROOT"
install -d -m 0700 -o "$BUILD_USER" -g "$BUILD_GROUP" "$BUILD_HOME"
# Migrate the first version of the layout as well as future releases: the
# service account must not be able to rewrite code that the root updater will
# execute on its next pass.
chown -R root:root "$RELEASES_ROOT" "$SOURCE_ROOT" "$STATE_ROOT"
chmod -R a+rX "$RELEASES_ROOT" "$SOURCE_ROOT"
chmod -R a-w "$RELEASES_ROOT" "$SOURCE_ROOT"
install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_ROOT/data" "$DATA_ROOT/storage"

# Only one updater may build or switch a release.
exec 9>"$LOCK_FILE"
flock -n 9 || { log INFO "another updater is already running; skipping"; exit 0; }

run_as_service() {
  runuser -u "$SERVICE_USER" -- env HOME="$SERVICE_HOME" PATH="/usr/local/bin:/usr/bin:/bin" "$@"
}

run_as_builder() {
  runuser -u "$BUILD_USER" -- env HOME="$BUILD_HOME" PATH="/usr/local/bin:/usr/bin:/bin" "$@"
}

atomic_link() {
  local target="$1"
  local temporary="${CURRENT_LINK}.next.$$"
  [[ -d "$target" ]] || fail "cannot point current release at missing directory: $target"
  rm -f "$temporary"
  ln -s "$target" "$temporary"
  mv -Tf "$temporary" "$CURRENT_LINK"
}

current_target() {
  readlink -f "$CURRENT_LINK" 2>/dev/null || true
}

current_commit() {
  local target
  target="$(current_target)"
  if [[ -n "$target" && -r "$target/.ocrdocs-release" ]]; then
    tr -d '[:space:]' <"$target/.ocrdocs-release"
  fi
}

state_link_target() {
  readlink -f "$1" 2>/dev/null || true
}

atomic_state_link() {
  local target="$1"
  local link_path="$2"
  local temporary="${link_path}.next.$$"
  [[ -d "$target" ]] || return 1
  rm -f "$temporary"
  ln -s "$target" "$temporary"
  mv -Tf "$temporary" "$link_path"
}

health_available() {
  local commit="${1:-$(current_commit)}"
  [[ -n "$commit" ]] && health_matches_commit "$commit"
}

database_backup() {
  local stamp backup
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup="$BACKUP_ROOT/app-$stamp.db"
  rm -f "$backup"
  python3 - "$DATA_ROOT/data/app.db" "$backup" <<'PY'
import sqlite3
import sys
from pathlib import Path

source_path = Path(sys.argv[1])
backup_path = Path(sys.argv[2])
if not source_path.is_file():
    raise SystemExit("database file is missing")
source_uri = source_path.resolve().as_uri() + "?mode=ro"
source = sqlite3.connect(source_uri, uri=True, timeout=10)
destination = sqlite3.connect(str(backup_path), timeout=10)
try:
    source.backup(destination, pages=1000, sleep=0.1)
    check = destination.execute("PRAGMA integrity_check").fetchone()
    if not check or check[0] != "ok":
        raise RuntimeError(f"integrity_check failed: {check!r}")
finally:
    destination.close()
    source.close()
PY
  chmod 0600 "$backup"
  # Keep a small local recovery window without allowing database backups to
  # grow without bound.
  find "$BACKUP_ROOT" -maxdepth 1 -type f -name 'app-*.db' -printf '%T@ %p\n' 2>/dev/null \
    | sort -nr | tail -n +4 | cut -d' ' -f2- | while IFS= read -r old_backup; do
        if [[ -n "$old_backup" ]]; then
          rm -f -- "$old_backup" "$old_backup-wal" "$old_backup-shm"
        fi
      done
  log INFO "SQLite backup verified before release switch: $backup"
}

recover_previous_if_unhealthy() {
  local current previous commit
  current="$(current_target)"
  commit="$(current_commit)"
  [[ -n "$current" && -n "$commit" ]] || return 0
  wait_for_health "$commit" 10 && return 0
  previous="$(state_link_target "$PREVIOUS_LINK")"
  if [[ -z "$previous" || ! -d "$previous" || "$previous" == "$current" ]]; then
    return 0
  fi
  log WARN "current release ${commit} is not healthy; restoring durable previous release"
  atomic_link "$previous" || fail "could not restore previous release"
  systemctl restart "$SERVER_SERVICE" || fail "previous release server did not restart"
  wait_for_health "$(current_commit)" || fail "previous release did not become healthy"
  log INFO "previous release restored successfully"
}

processing_jobs() {
  # The updater uses the standard-library SQLite client rather than exposing
  # the worker bearer token or adding another database dependency.
  run_as_service python3 - "$DATA_ROOT/data/app.db" <<'PY'
import sqlite3
import sys

path = sys.argv[1]
uri = "file:" + path + "?mode=ro"
try:
    connection = sqlite3.connect(uri, uri=True, timeout=2)
    try:
        row = connection.execute(
            "SELECT COUNT(*) FROM jobs WHERE status = 'processing'"
        ).fetchone()
        print(int(row[0] if row else 0))
    finally:
        connection.close()
except Exception:
    # A transient DB lock must not make the updater claim the queue is empty.
    print("-1")
PY
}

wait_for_worker_idle() {
  local attempt count
  for ((attempt = 1; attempt <= WORKER_DRAIN_RETRIES; attempt++)); do
    count="$(processing_jobs)"
    if [[ "$count" == "0" ]]; then
      return 0
    fi
    log INFO "worker still has ${count} processing job(s); waiting (${attempt}/${WORKER_DRAIN_RETRIES})"
    sleep "$WORKER_DRAIN_INTERVAL_SECONDS"
  done
  return 1
}

refresh_lite_workers() {
  local force_refresh="${1:-0}"
  local unit count
  if [[ "$force_refresh" != "1" && ! -f "$STATE_ROOT/worker-pending-commit" ]]; then
    return 0
  fi
  while IFS= read -r unit; do
    [[ -n "$unit" ]] || continue
    if systemctl is-active --quiet "$unit"; then
      count="$(processing_jobs)"
      if [[ "$count" == "0" ]]; then
        if systemctl restart "$unit"; then
          log INFO "refreshed lite worker ${unit}"
        else
          log WARN "lite worker ${unit} failed to restart; it remains on its previous release"
        fi
      else
        log WARN "lite worker ${unit} has active work; refresh deferred"
      fi
    fi
  done < <(
    systemctl list-units --all --type=service --no-legend 'ocrdocs-worker-lite@*.service' 2>/dev/null \
      | awk '{print $1}'
  )
}

restart_worker_when_safe() {
  local commit="$1"
  local force_refresh="${2:-0}"
  local pending_file="$STATE_ROOT/worker-pending-commit"

  # A no-op timer pass must not bounce a healthy worker every 15 minutes, but it
  # must still notice a dead or stopped worker: the 2026-12-21 outage left
  # ocrdocs-worker.service inactive for 35+ minutes while this function logged
  # "already marked current" and never started it. Bring it back up instead.
  if ! systemctl is-active --quiet "$WORKER_SERVICE"; then
    log WARN "worker service is not active; starting it on release ${commit}"
    if systemctl start "$WORKER_SERVICE" && sleep 2 && systemctl is-active --quiet "$WORKER_SERVICE"; then
      rm -f "$pending_file"
      log INFO "worker is active on release ${commit}"
    else
      log ERROR "worker failed to start on release ${commit}; will retry on the next timer run"
    fi
    return 0
  fi

  # The caller passes force_refresh=1 only after switching to a new release; an
  # ordinary pass refreshes only an already-pending failed/deferred update.
  if [[ ! -f "$pending_file" && "$force_refresh" != "1" ]]; then
    log INFO "worker is already marked current; no restart needed"
    return 0
  fi
  printf '%s\n' "$commit" >"$pending_file"

  if ! wait_for_worker_idle; then
    log WARN "worker has active work; update is live, worker refresh deferred until the next timer run"
    return 0
  fi

  log INFO "restarting worker on release ${commit}"
  if systemctl restart "$WORKER_SERVICE" && sleep 2 && systemctl is-active --quiet "$WORKER_SERVICE"; then
    rm -f "$pending_file"
    log INFO "worker is active on release ${commit}"
    return 0
  fi

  log ERROR "worker failed to start on release ${commit}; refresh remains pending"
  return 0
}

health_matches_commit() {
  local commit="$1"
  [[ -n "$commit" && -x "$HEALTH_GATE_SCRIPT" ]] || return 1
  python3 "$HEALTH_GATE_SCRIPT" --url "$HEALTH_URL" --expected-commit "$commit" --mode deploy >/dev/null 2>&1
}

wait_for_health() {
  local commit="$1"
  local retries="${2:-$HEALTH_RETRIES}"
  local attempt
  for ((attempt = 1; attempt <= retries; attempt++)); do
    if health_matches_commit "$commit"; then
      return 0
    fi
    sleep "$HEALTH_INTERVAL_SECONDS"
  done
  return 1
}

prune_releases() {
  local keep="$KEEP_RELEASES"
  [[ "$keep" =~ ^[1-9][0-9]*$ ]] || keep=3
  local current previous last_good
  current="$(current_target)"
  previous="$(state_link_target "$PREVIOUS_LINK")"
  last_good="$(state_link_target "$LAST_GOOD_LINK")"
  local old
  while IFS= read -r old; do
    [[ -n "$old" ]] || continue
    [[ "$old" == "$current" || "$old" == "$previous" || "$old" == "$last_good" ]] && continue
    # Only remove directories whose names are full commit hashes. Never let a
    # malformed path turn housekeeping into an unbounded delete.
    if [[ "$old" =~ /[0-9a-f]{40}$ ]]; then
      rm -rf -- "$old"
    fi
  done < <(
    find "$RELEASES_ROOT" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended \
      -regex '.*/[0-9a-f]{40}' -printf '%T@ %p\n' 2>/dev/null \
      | sort -nr | tail -n "+$((keep + 1))" | cut -d' ' -f2-
  )
}

refresh_control_plane() {
  local release_dir="$1"
  local candidate_unit temporary log_target

  # Install the health gate helper first: the next timer run invokes it from
  # health_matches_commit(), and bash -n/python syntax checks keep a broken
  # helper from replacing the working copy.
  if [[ -s "$release_dir/scripts/ocrdocs_health_gate.py" ]] && python3 -c 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$release_dir/scripts/ocrdocs_health_gate.py"; then
    temporary="/usr/local/sbin/.ocrdocs-health-gate.$$"
    if install -m 0750 "$release_dir/scripts/ocrdocs_health_gate.py" "$temporary" && mv -Tf "$temporary" "$HEALTH_GATE_SCRIPT"; then
      log INFO "installed the release's health gate helper for the next timer run"
    else
      rm -f "$temporary"
      log WARN "could not refresh health gate helper; keeping the current copy"
    fi
  else
    log WARN "release health gate helper failed syntax validation; keeping the current copy"
  fi

  # The updater must be able to repair future updater bugs without requiring a
  # second manual deployment. The running shell keeps its open script inode;
  # the next timer invocation uses this atomically replaced copy.
  if [[ -s "$release_dir/scripts/ocrdocs-auto-update.sh" ]] && bash -n "$release_dir/scripts/ocrdocs-auto-update.sh"; then
    temporary="/usr/local/sbin/.ocrdocs-auto-update.$$"
    if install -m 0750 "$release_dir/scripts/ocrdocs-auto-update.sh" "$temporary" && mv -Tf "$temporary" /usr/local/sbin/ocrdocs-auto-update; then
      log INFO "installed the release's updater script for the next timer run"
    else
      rm -f "$temporary"
      log WARN "could not refresh the updater script; the current copy remains active"
    fi
  else
    log WARN "release updater script failed syntax validation; keeping the current updater"
  fi

  # Unit changes are uncommon, but refresh them too when systemd can validate
  # them. A bad future unit must not take down the already-running application.
  for unit in ocrdocs-update.service ocrdocs-update.timer ocrdocs-update.path; do
    candidate_unit="$release_dir/deploy/$unit"
    [[ -s "$candidate_unit" ]] || continue
    if systemd-analyze verify "$candidate_unit" >/dev/null 2>&1; then
      log_target="/etc/systemd/system/.${unit}.$$"
      if install -m 0644 "$candidate_unit" "$log_target" && mv -Tf "$log_target" "/etc/systemd/system/$unit"; then
        log INFO "refreshed systemd unit ${unit}"
      else
        rm -f "$log_target"
        log WARN "could not refresh systemd unit ${unit}; keeping the current unit"
      fi
    else
      log WARN "new ${unit} failed systemd validation; keeping the current unit"
    fi
  done
  systemctl daemon-reload || log WARN "systemd daemon-reload failed after unit refresh"
  for unit in ocrdocs-update.timer ocrdocs-update.path; do
    systemctl is-enabled --quiet "$unit" || systemctl enable "$unit" || log WARN "could not enable ${unit}"
    systemctl is-active --quiet "$unit" || systemctl start "$unit" || log WARN "could not start ${unit}"
  done
}

# If a previous power loss left an unverified release selected, recover from
# the durable pointer before attempting another update.
recover_previous_if_unhealthy

# Keep a shell-safe record of the last successful run without putting secrets
# in the repository or in the updater's command line.
printf '%s\n' "$RUN_STARTED_AT" >"$STATE_ROOT/last-run-started"
PREVIOUS_TARGET="$(current_target)"

# The source checkout is updater-owned. It is never the live application and
# can therefore be reset/fetched without touching runtime data or user files.
set_stage fetch
if [[ ! -d "$SOURCE_ROOT/.git" ]]; then
  rm -rf -- "$SOURCE_ROOT"
  install -d -m 0750 -o root -g root "$SOURCE_ROOT"
  log INFO "creating updater source checkout"
  git clone --filter=blob:none --no-checkout "$REPO_URL" "$SOURCE_ROOT"
else
  git -C "$SOURCE_ROOT" remote set-url origin "$REPO_URL"
fi

log INFO "fetching ${BRANCH} from ${REPO_URL}"
git -C "$SOURCE_ROOT" fetch --prune --depth=1 origin "$BRANCH"
COMMIT="$(git -C "$SOURCE_ROOT" rev-parse FETCH_HEAD)"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "updater received an invalid commit id"
git -C "$SOURCE_ROOT" checkout --detach --force "$COMMIT" >/dev/null

PREVIOUS_COMMIT="$(current_commit)"
if [[ "$PREVIOUS_COMMIT" == "$COMMIT" ]]; then
  set_stage health
  if health_matches_commit "$COMMIT"; then
    log INFO "already on current commit ${COMMIT}; refreshing worker if needed"
    set_stage worker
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

set_stage build
log INFO "building release ${COMMIT}"
BUILD_DIR="$(mktemp -d "$BUILD_ROOT/.build-${COMMIT}.XXXXXX")"
# git archive is a clean, tracked-file-only input: secrets, data, uploads,
# node_modules, and local build artifacts cannot leak into a release. The
# archive is extracted as root, then only the isolated builder can run the
# dependency lifecycle and compiler.
git -C "$SOURCE_ROOT" archive "$COMMIT" | tar -x -C "$BUILD_DIR"
chown -R "$BUILD_USER:$BUILD_GROUP" "$BUILD_DIR"

log INFO "installing locked Node dependencies"
run_as_builder npm --prefix "$BUILD_DIR" ci --no-fund
log INFO "type-checking release source"
run_as_builder npm --prefix "$BUILD_DIR" run lint
log INFO "building production frontend and server bundle"
run_as_builder npm --prefix "$BUILD_DIR" run build
[[ -s "$BUILD_DIR/dist/index.html" ]] || fail "build did not produce dist/index.html"
[[ -s "$BUILD_DIR/dist/server.cjs" ]] || fail "build did not produce dist/server.cjs"
run_as_builder node --check "$BUILD_DIR/dist/server.cjs"

# The service account consumes releases read-only. Only the root updater can
# replace them, so a compromised web/worker process cannot rewrite the next
# release or its marker.
chown -R root:root "$BUILD_DIR"
chmod -R a+rX "$BUILD_DIR"
chmod -R a-w "$BUILD_DIR"

# Runtime paths deliberately remain outside the release. The symlinks also
# preserve relative-path compatibility for code that expects data/ or storage/.
printf '%s\n' "$COMMIT" >"$BUILD_DIR/.ocrdocs-release"
chown "$SERVICE_USER:$SERVICE_USER" "$BUILD_DIR/.ocrdocs-release"
chmod 0644 "$BUILD_DIR/.ocrdocs-release"
ln -s "$DATA_ROOT/.env" "$BUILD_DIR/.env"
ln -s "$DATA_ROOT/.env.worker" "$BUILD_DIR/.env.worker"
ln -s "$DATA_ROOT/data" "$BUILD_DIR/data"
ln -s "$DATA_ROOT/storage" "$BUILD_DIR/storage"
chown -h "$SERVICE_USER:$SERVICE_USER" "$BUILD_DIR/.env" "$BUILD_DIR/.env.worker" "$BUILD_DIR/data" "$BUILD_DIR/storage"
chmod 0755 "$BUILD_DIR/scripts/pre-parse.sh" 2>/dev/null || true

RELEASE_DIR="$RELEASES_ROOT/$COMMIT"
if [[ -e "$RELEASE_DIR" ]]; then
  log INFO "release directory already exists; replacing incomplete build"
  [[ "$RELEASE_DIR" != "$(current_target)" ]] || fail "refusing to replace the active release"
  rm -rf -- "$RELEASE_DIR"
fi
mv -- "$BUILD_DIR" "$RELEASE_DIR"
BUILD_DIR=""

log INFO "switching current release to ${COMMIT}"
if [[ -n "$PREVIOUS_TARGET" && -d "$PREVIOUS_TARGET" ]]; then
  atomic_state_link "$PREVIOUS_TARGET" "$PREVIOUS_LINK" || fail "could not persist previous release pointer"
fi
set_stage backup
database_backup
set_stage switch
atomic_link "$RELEASE_DIR"
SWITCHED=1
set_stage health
systemctl restart "$SERVER_SERVICE"
if ! wait_for_health "$COMMIT"; then
  fail "new release did not become healthy; rolling back"
fi

set_stage control-plane
refresh_control_plane "$RELEASE_DIR"
atomic_state_link "$RELEASE_DIR" "$LAST_GOOD_LINK" || log WARN "could not persist last-good release pointer"
log INFO "server is healthy on ${COMMIT}; refreshing worker when its queue is idle"
set_stage worker
restart_worker_when_safe "$COMMIT" 1
refresh_lite_workers 1
prune_releases
printf '%s\n' "$COMMIT" >"$STATE_ROOT/last-success-commit"
printf '%s\n' "$(date --iso-8601=seconds)" >"$STATE_ROOT/last-success-time"
log INFO "update complete: ${COMMIT}"
exit 0
