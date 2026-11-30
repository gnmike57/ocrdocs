set -euo pipefail
DB=/home/flak3dd/ocrdocs/data/app.db
SRC=/home/nick/llamaparse_bulk/results/rc_extract_verified_linux.jsonl
SAFETY=/var/lib/ocrdocs-updater/backups/pre-rear-reconcile-safety-$(date -u +%Y%m%dT%H%M%SZ).db
APPLY_BACK=/var/lib/ocrdocs-updater/backups/pre-rear-reconcile-apply-$(date -u +%Y%m%dT%H%M%SZ).db
sudo systemctl stop ocrdocs-update.timer ocrdocs-server.service ocrdocs-worker.service
sudo install -d -o root -g root -m 700 /var/lib/ocrdocs-updater/backups
sudo python3 - "$DB" "$SAFETY" <<'PY'
import sqlite3,sys,os
src=sqlite3.connect(sys.argv[1],timeout=60)
dst=sqlite3.connect(sys.argv[2])
src.backup(dst,pages=1000,sleep=0.05)
dst.commit(); dst.close(); src.close()
os.chmod(sys.argv[2],0o600)
print('safety_backup_created',os.path.getsize(sys.argv[2]))
PY
set +e
sudo python3 /home/flak3dd/ocrdocs-current/scripts/reconcile_verified_corpus.py \
  --in "$SRC" --db "$DB" --backup "$APPLY_BACK" --apply --conflict-policy verified
rc=$?
set -e
if [ "$rc" -ne 0 ]; then
  sudo systemctl start ocrdocs-server.service ocrdocs-worker.service ocrdocs-update.timer || true
  exit "$rc"
fi
sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py --db "$DB"
sudo systemctl start ocrdocs-server.service ocrdocs-worker.service ocrdocs-update.timer
printf 'apply_exit=0\n'