set -euo pipefail
DB=/home/flak3dd/ocrdocs/data/app.db
BACK=/var/lib/ocrdocs-updater/backups/pre-critical-audit-$(date -u +%Y%m%dT%H%M%SZ).db
sudo systemctl stop ocrdocs-update.timer ocrdocs-server.service ocrdocs-worker.service
sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py --db "$DB" --backup "$BACK" --apply
sudo systemctl start ocrdocs-server.service ocrdocs-worker.service ocrdocs-update.timer
printf 'critical_audit_apply=0\n'