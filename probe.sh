set -e
echo "=== ACTIVE ENV ==="
systemctl show ocrdocs-server -p Environment | tr ' ' '\n' | grep -E 'HOST=|PORT=|OCRDOCS_' || true
echo "=== DROPIN FILES (mtime) ==="
ls -la --time-style=long-iso /etc/systemd/system/ocrdocs-server.service.d/
echo "=== DNS ==="
getent hosts ocr.local || echo "ocr.local: none"
getent hosts ocrdocs.local || echo "ocrdocs.local: none"
echo "=== MDNS UNITS ==="
systemctl list-units --all --no-legend | grep -iE 'mdns|avahi' || echo none
echo "=== IMPORT ENABLED? ==="
systemctl show ocrdocs-server -p Environment | grep -c IMPORT_ENABLED || true
echo "=== pre-parse deps ==="
for b in bash 7z file md5sum; do printf '%s ' "$b"; command -v $b || echo MISSING; done