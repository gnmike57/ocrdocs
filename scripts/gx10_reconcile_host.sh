#!/usr/bin/env bash
# Reconcile OCRdocs host configuration from deploy/gx10 templates (GX10, root).
#
# --check (default): report OK/CHANGED/DRIFT/WARN, exit 1 if any DRIFT.
# --apply: atomically install templates, fix the LAN mDNS address, ensure
#          /etc/hosts and the mDNS alias list, reload only what changed.
#
# Scope: OCRdocs updater + mDNS aliases + Caddy IP vhost + the alias daemon.
# Jingwei host files are handled by the separate Jingwei installer (T9).
set -uo pipefail

MODE="check"
case "${1:-}" in
  --check|"") MODE="check" ;;
  --apply) MODE="apply" ;;
  *) echo "usage: $0 [--check|--apply]" >&2; exit 2 ;;
esac

TEMPLATES="${GX10_TEMPLATES:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../deploy/gx10" && pwd)}"
LAN_IP="$(ip -4 route show default | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1)"
[[ -n "$LAN_IP" ]] || { echo "WARN cannot determine LAN address"; LAN_IP="192.168.1.229"; }
drift=0; changed=0
say() { printf '%s %s\n' "$1" "$2"; }
cmp_install() { # cmp_install <template> <target> <mode>
  local src="$1" dst="$2" mode="${3:-0644}"
  if [[ -f "$dst" ]] && cmp -s "$src" "$dst"; then say OK "$dst"; return 0; fi
  drift=1
  if [[ "$MODE" == apply ]]; then
    install -D -m "$mode" "$src" "$dst" && say CHANGED "$dst" && changed=1 || say WARN "$dst install failed"
  else
    say DRIFT "$dst"
  fi
}

cmp_install "$TEMPLATES/ocrdocs-update.service.d/repo.conf" \
  /etc/systemd/system/ocrdocs-update.service.d/repo.conf
cmp_install "$TEMPLATES/logrotate-ocrdocs" /etc/logrotate.d/ocrdocs
cmp_install "$TEMPLATES/gx10-mdns-aliases.service.d/restart.conf" \
  /etc/systemd/system/gx10-mdns-aliases.service.d/restart.conf
cmp_install "$TEMPLATES/ocrdocs-server.service.d/oom.conf" \
  /etc/systemd/system/ocrdocs-server.service.d/zz-ocrdocs-oom.conf
cmp_install "$TEMPLATES/systemd-resolved-fallback.conf" /etc/systemd/resolved.conf.d/fallback.conf

# Host metrics (T11): observe-only snapshot used by the off-host monitor.
if [[ -f /opt/gx10-host-metrics ]] && cmp -s "$TEMPLATES/../../scripts/gx10_host_metrics.py" /opt/gx10-host-metrics; then
  say OK /opt/gx10-host-metrics
else
  drift=1
  if [[ "$MODE" == apply ]]; then
    install -m 0755 "$TEMPLATES/../../scripts/gx10_host_metrics.py" /opt/gx10-host-metrics \
      && say CHANGED /opt/gx10-host-metrics && changed=1
  else
    say DRIFT /opt/gx10-host-metrics
  fi
fi
cmp_install "$TEMPLATES/gx10-host-metrics.service" /etc/systemd/system/gx10-host-metrics.service
cmp_install "$TEMPLATES/gx10-host-metrics.timer" /etc/systemd/system/gx10-host-metrics.timer

# Alias daemon: the version that reads the LAN address from the default route
# instead of advertising the NordVPN interface (10.5.0.2).
if cmp -s "$TEMPLATES/gx10_sync_daemon.py" /opt/gx10_sync_daemon.py; then
  say OK /opt/gx10_sync_daemon.py
else
  drift=1
  if [[ "$MODE" == apply ]]; then
    backup="/var/backups/gx10_sync_daemon.py.$(date +%Y%m%dT%H%M%S)"
    cp -a /opt/gx10_sync_daemon.py "$backup" 2>/dev/null || true
    install -m 0755 "$TEMPLATES/gx10_sync_daemon.py" /opt/gx10_sync_daemon.py \
      && say CHANGED /opt/gx10_sync_daemon.py && changed=1
  else
    say DRIFT /opt/gx10_sync_daemon.py
  fi
fi

# Caddy: LAN-IP vhost so plain-IP HTTP reaches OCRdocs, not the pdfsurgeon
# catch-all. The block mirrors the ocr.local vhost.
caddy_state="$(python3 - "$LAN_IP" "$MODE" <<'PY'
import sys
from pathlib import Path

ip, mode = sys.argv[1], sys.argv[2]
path = Path("/etc/caddy/Caddyfile")
text = path.read_text()
marker = f"http://{ip} {{"
result = "OK"
if marker not in text:
    if mode != "apply":
        print("DRIFT")
        raise SystemExit
    block = f'''http://{ip} {{
\t@trusted_origin expression {{http.request.header.Origin}}.matches("^http://(192\\\\.168\\\\.\\\\d{{1,3}}\\\\.\\\\d{{1,3}}|10\\\\.\\\\d{{1,3}}\\\\.\\\\d{{1,3}}\\\\.\\\\d{{1,3}}|127\\\\.0\\\\.0\\\\.1|localhost|abliterated\\\\.local|ocr\\\\.local)(:(3000|5173))?$")
\theader @trusted_origin Access-Control-Allow-Origin "{{http.request.header.Origin}}"
\theader @trusted_origin Vary Origin
\theader Cache-Control "no-cache, must-revalidate"
\treverse_proxy 127.0.0.1:3000 {{
\t\theader_up Host {{upstream_hostport}}
\t}}
}}

'''
    anchor = "http://ocr.local {"
    if anchor not in text:
        print("WARN anchor-ocr-vhost-missing")
        raise SystemExit
    path.write_text(text.replace(anchor, block + anchor, 1))
    result = "CHANGED"
print(result)
PY
)"
case "$caddy_state" in
  CHANGED) drift=1; changed=1; say CHANGED "/etc/caddy/Caddyfile $LAN_IP vhost" ;;
  DRIFT) drift=1; say DRIFT "/etc/caddy/Caddyfile $LAN_IP vhost" ;;
  OK) say OK "/etc/caddy/Caddyfile $LAN_IP vhost" ;;
  *) say WARN "$caddy_state" ;;
esac

# /etc/hosts: keep existing lines/comments; ensure both tokens sit on the LAN
# IP line (append tokens there, or append a new line when no such line exists).
hosts_state="$(python3 - "$LAN_IP" "$MODE" <<'PY'
import sys
from pathlib import Path

ip, mode = sys.argv[1], sys.argv[2]
path = Path("/etc/hosts")
lines = path.read_text().splitlines()
want = ["ocr.local", "hack.local"]
for line in lines:
    parts = line.split()
    if len(parts) >= 2 and parts[0] == ip and not line.lstrip().startswith("#"):
        missing = [w for w in want if w not in parts[1:]]
        if not missing:
            print("OK")
            raise SystemExit
        if mode == "apply":
            path.write_text("\n".join(lines).replace(line, line + " " + " ".join(missing)) + "\n")
            print("CHANGED")
            raise SystemExit
        print("DRIFT")
        raise SystemExit
if mode == "apply":
    path.write_text("\n".join(lines) + f"\n{ip} {' '.join(want)} # OCRdocs/Jingwei LAN aliases\n")
    print("CHANGED")
else:
    print("DRIFT")
PY
)"
case "$hosts_state" in
  CHANGED) drift=1; changed=1; say CHANGED "/etc/hosts aliases" ;;
  DRIFT) drift=1; say DRIFT "/etc/hosts aliases" ;;
  OK) say OK "/etc/hosts aliases" ;;
  *) say WARN "$hosts_state" ;;
esac

# mDNS alias list: additive only, never reorder existing names.
CONF=/etc/gx10/mdns-aliases.conf
missing=""
for name in ocr.local hack.local; do
  grep -qxF "$name" "$CONF" 2>/dev/null || missing="$missing $name"
done
if [[ -z "$missing" ]]; then
  say OK "$CONF"
else
  drift=1
  if [[ "$MODE" == apply ]]; then
    printf '%s\n' $missing >> "$CONF" && say CHANGED "$CONF" && changed=1
  else
    say DRIFT "$CONF"
  fi
fi

if [[ "$MODE" == apply ]]; then
  if (( changed )); then
    systemctl daemon-reload
    if [[ "$caddy_state" == CHANGED ]]; then
      caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
        && systemctl reload caddy || say WARN "caddy reload failed after validation"
    fi
    systemctl restart gx10-mdns-aliases.service || say WARN "mdns alias restart failed"
    systemctl enable --now gx10-host-metrics.timer >/dev/null 2>&1 || say WARN "host metrics timer could not be enabled"
    systemctl restart systemd-resolved >/dev/null 2>&1 || say WARN "systemd-resolved restart failed"
    sleep 3
  fi
fi

# Verify the observable outcomes (read-only).
logrotate -d /etc/logrotate.d/ocrdocs >/dev/null 2>&1 && say OK "logrotate -d" || say WARN "logrotate -d"
for unit in ocrdocs-update.timer ocrdocs-update.path gx10-mdns-aliases.service; do
  systemctl is-active --quiet "$unit" && say OK "$unit active" || say WARN "$unit inactive"
done
for name in ocr.local hack.local; do
  resolved="$(avahi-resolve -4 -n "$name" 2>/dev/null | awk '{print $2}')"
  if [[ "$resolved" == "$LAN_IP" ]]; then
    say OK "mDNS $name -> $LAN_IP"
  else
    drift=1; say DRIFT "mDNS $name -> ${resolved:-none} (want $LAN_IP)"
  fi
done
if getent hosts github.com >/dev/null 2>&1; then
  say OK "public DNS resolution"
else
  say WARN "public DNS resolution failed"
fi

say SUMMARY "mode=$MODE changed=$changed drift=$drift"
[[ $drift -eq 0 ]] && exit 0
exit 1
