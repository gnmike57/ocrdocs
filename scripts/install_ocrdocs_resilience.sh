#!/usr/bin/env bash
#
# install_ocrdocs_resilience.sh — install the host-level self-healing layer.
#
# Run as root on the host that serves ocr.local:
#   sudo bash scripts/install_ocrdocs_resilience.sh
#
# This complements install_ocrdocs_auto_update.sh (which owns releases and
# rollback). It adds:
#   * /usr/local/sbin/ocrdocs-watchdog + ocrdocs-watchdog.{service,timer}
#     -> every 2 minutes: server health, node survival, worker survival,
#        queue evidence, verified database backup (see the script for details).
#   * Restart=always drop-ins for the server and worker units, so a crash is
#     restarted by systemd even if the watchdog is somehow not running.
#   * /etc/default/ocrdocs-watchdog with conservative defaults (editable).
#
# It is idempotent and non-destructive: it creates or refreshes units and the
# watchdog script only; it does not touch the database, uploads, or releases.
set -Eeuo pipefail
umask 027

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${1:-$(cd -- "$SCRIPT_DIR/.." && pwd)}"

[[ "${EUID}" -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
[[ -f "$PROJECT_DIR/scripts/ocrdocs-watchdog.sh" ]] || { echo "missing scripts/ocrdocs-watchdog.sh under $PROJECT_DIR" >&2; exit 1; }
[[ -f "$PROJECT_DIR/deploy/ocrdocs-watchdog.service" ]] || { echo "missing deploy/ocrdocs-watchdog.service" >&2; exit 1; }
[[ -f "$PROJECT_DIR/deploy/ocrdocs-watchdog.timer" ]] || { echo "missing deploy/ocrdocs-watchdog.timer" >&2; exit 1; }

echo "== installing watchdog script"
install -m 0755 "$PROJECT_DIR/scripts/ocrdocs-watchdog.sh" /usr/local/sbin/ocrdocs-watchdog

echo "== installing systemd units"
install -m 0644 "$PROJECT_DIR/deploy/ocrdocs-watchdog.service" /etc/systemd/system/ocrdocs-watchdog.service
install -m 0644 "$PROJECT_DIR/deploy/ocrdocs-watchdog.timer" /etc/systemd/system/ocrdocs-watchdog.timer

# Server and worker must be restarted by systemd even without the watchdog.
for svc in ocrdocs-server.service ocrdocs-worker.service; do
  if [[ -f "/etc/systemd/system/$svc" ]]; then
    install -d -m 0755 "/etc/systemd/system/$svc.d"
    cat >"/etc/systemd/system/$svc.d/zz-resilience.conf" <<'CONF'
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=5
CONF
    chmod 0644 "/etc/systemd/system/$svc.d/zz-resilience.conf"
    echo "   restart=always drop-in installed for $svc"
  fi
done

if [[ ! -f /etc/default/ocrdocs-watchdog ]]; then
  cat >/etc/default/ocrdocs-watchdog <<'CONF'
# OCRDocs watchdog settings (see docs/OCR_LOCAL_RESILIENCE.md).
# 1 = attempt automatic repair (reinstall node, roll back a release, restart
# workers); set to 0 to make the watchdog observe and log only.
OCRDOCS_WATCHDOG_AUTO_REPAIR=1
# A queued job older than this many seconds is logged as CRITICAL evidence.
# The server's own ladder parks jobs at OCRDOCS_RESCUE_REVIEW_AFTER_SECONDS.
OCRDOCS_WATCHDOG_QUEUE_CRITICAL_SECONDS=3600
# Daily verified SQLite backup, rotated; 0 disables.
OCRDOCS_WATCHDOG_BACKUP=1
OCRDOCS_WATCHDOG_BACKUP_KEEP=7
OCRDOCS_WATCHDOG_BACKUP_INTERVAL_SECONDS=86400
CONF
  chmod 0644 /etc/default/ocrdocs-watchdog
  echo "   wrote /etc/default/ocrdocs-watchdog"
fi

systemctl daemon-reload
systemctl enable --now ocrdocs-watchdog.timer

echo "== first run (synchronously, so failures are visible now)"
if systemctl start ocrdocs-watchdog.service; then
  echo "watchdog run complete:"
  if [[ -r /var/lib/ocrdocs-updater/watchdog-status.json ]]; then
    cat /var/lib/ocrdocs-updater/watchdog-status.json
  fi
else
  echo "watchdog run failed; inspect: journalctl -u ocrdocs-watchdog.service -n 100 --no-pager" >&2
  exit 1
fi

echo
echo "Installed. Useful commands:"
echo "  systemctl list-timers ocrdocs-watchdog.timer"
echo "  journalctl -u ocrdocs-watchdog.service -n 100 --no-pager"
echo "  cat /var/lib/ocrdocs-updater/watchdog-status.json"
