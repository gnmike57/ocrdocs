echo '=== PUBLISHER OF OCR.LOCAL (current source of truth) ==='
cat /etc/avahi/hosts/* 2>/dev/null || echo 'no /etc/avahi/hosts entries'
pgrep -af avahi-publish || echo 'no avahi-publish process running'
echo '=== DEPLOYED INSTALLER HOST LINE (regression check) ==='
grep -n 'Environment=HOST' /home/flak3dd/ocrdocs-current/scripts/install_ocrdocs_auto_update.sh 2>/dev/null || echo 'installer not in current release'
echo '=== APPLY: ufw allow 3000 ==='
sudo -n ufw allow from 192.168.0.0/16 to any port 3000 proto tcp comment 'ocrdocs http (LAN)' || sudo -n ufw allow from 192.168.0.0/16 to any port 3000 proto tcp
sudo -n ufw allow from 100.64.0.0/10 to any port 3000 proto tcp comment 'ocrdocs http (tailscale)' || sudo -n ufw allow from 100.64.0.0/10 to any port 3000 proto tcp
sudo -n ufw allow from 10.0.0.0/8 to any port 3000 proto tcp comment 'ocrdocs http (private)' || sudo -n ufw allow from 10.0.0.0/8 to any port 3000 proto tcp
echo '=== APPLY: bind fix ==='
CONF=/etc/systemd/system/ocrdocs-server.service.d/zz-ocrdocs-release.conf
sudo -n cp "$CONF" "$CONF.bak.$(date +%Y%m%d-%H%M%S)"
sudo -n sed -i 's/^Environment=HOST=127\.0\.0\.1$/Environment=HOST=0.0.0.0/' "$CONF"
grep -n 'Environment=HOST' "$CONF"
sudo -n systemctl daemon-reload
sudo -n systemctl restart ocrdocs-server
sleep 4
echo '=== POST-FIX VERIFY (from host) ==='
systemctl is-active ocrdocs-server
ss -tln | grep ':3000 '
curl -s -m 5 -o /dev/null -w 'host loopback -> HTTP %{http_code}\n' http://127.0.0.1:3000/api/health
curl -s -m 5 -o /dev/null -w 'host LAN IP  -> HTTP %{http_code}\n' http://192.168.4.103:3000/api/health
sudo -n ufw status | grep 3000 || echo 'ufw: no 3000 rule?!'
