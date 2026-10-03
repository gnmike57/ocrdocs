echo '=== LISTEN on 3000 ==='
ss -tln 2>/dev/null | grep -E ':3000 ' || echo 'NOTHING LISTENING on :3000'
echo '=== SERVICE STATES ==='
systemctl is-active ocrdocs-server ocrdocs-worker ocrdocs-mdns-alias avahi-daemon 2>&1
echo '=== HEALTH FROM HOST ITSELF ==='
curl -s -m 5 -o /dev/null -w 'via 127.0.0.1 -> HTTP %{http_code}\n' http://127.0.0.1:3000/api/health || echo '127.0.0.1 failed'
curl -s -m 5 -o /dev/null -w 'via 192.168.4.103 -> HTTP %{http_code}\n' http://192.168.4.103:3000/api/health || echo 'LAN-IP failed'
echo '=== FIREWALL ==='
sudo -n ufw status verbose 2>&1 | head -25 || true
sudo -n iptables -S 2>&1 | head -25 || true
echo '=== MDNS ALIAS UNIT ==='
systemctl status ocrdocs-mdns-alias --no-pager 2>&1 | head -18
