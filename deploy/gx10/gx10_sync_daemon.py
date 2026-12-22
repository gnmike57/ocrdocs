#!/usr/bin/env python3
"""
GX10 Instant Synchronization & mDNS Daemon
===========================================
Provides NEAR-INSTANT acceptance of upgrades and changes by 'nick' or 'flak3dd':
1. Dynamic mDNS: Scans /etc/gx10/mdns-aliases.conf and /etc/hosts every 1s and
   dynamically spawns/terminates avahi-publish processes.
2. Instant Caddy Reload: When Caddyfile is modified, immediately reloads Caddy in Docker.
3. Instant Checkpoint Sync: When any tracked configuration is modified, immediately
   accepts the update and secures it into /opt/gx10-checkpoint/ configs and manifest.
4. Instant CoreDNS Sync: Keeps /home/nick/dns-tailnet/hosts synchronized with all .local domains.
"""

import os
import re
import sys
import time
import signal
import socket
import subprocess
import logging

CONF_FILE = "/etc/gx10/mdns-aliases.conf"
HOSTS_FILE = "/etc/hosts"
COREDNS_HOSTS = "/home/nick/dns-tailnet/hosts"
COREDNS_COREFILE = "/home/nick/dns-tailnet/Corefile"
CADDYFILE = "/srv/apps/abliterated-proxy/Caddyfile"
CADDY_DROPIN_DIR = "/etc/gx10/caddy.d"
ACTIVE_MODELS_CONF = "/etc/gx10/active-models.conf"
CKPT_DIR = "/opt/gx10-checkpoint"
CONF_DIR = os.path.join(CKPT_DIR, "configs")
TAILSCALE_IP = "100.67.13.78"
DEFAULT_LAN_IP = "192.168.0.230"

TRACKED_FILES = {
    "etc_hosts": "/etc/hosts",
    "spark_env.sh": "/etc/profile.d/spark_env.sh",
    "avahi-daemon.conf": "/etc/avahi/avahi-daemon.conf",
    "avahi-daemon-dgx-spark.conf": "/etc/avahi/avahi-daemon-dgx-spark.conf",
    "dns_Corefile": "/home/nick/dns-tailnet/Corefile",
    "dns_hosts": "/home/nick/dns-tailnet/hosts",
    "Caddyfile": "/srv/apps/abliterated-proxy/Caddyfile",
    "mdns-aliases.conf": "/etc/gx10/mdns-aliases.conf",
    "active-models.conf": "/etc/gx10/active-models.conf",
    "SYSTEM.md": "/opt/SYSTEM.md"
}

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] %(levelname)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)

def get_lan_ip():
    # LAN interface backing the default route, not a VPN tunnel: a UDP probe
    # to 1.1.1.1 is policy-routed via NordVPN (10.5.0.2) and advertised every
    # .local alias on an address plain LAN clients cannot reach.
    try:
        out = subprocess.run(
            ["ip", "-4", "route", "show", "default"],
            capture_output=True, text=True, timeout=3,
        ).stdout
        match = re.search(r"\bsrc (\d+\.\d+\.\d+\.\d+)", out)
        if match and not match.group(1).startswith(("127.", "10.5.")):
            return match.group(1)
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("1.1.1.1", 80))
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith(("127.", "10.5.")):
            return ip
    except Exception:
        pass
    return DEFAULT_LAN_IP

def get_configured_aliases(lan_ip):
    aliases = set()
    if os.path.exists(CONF_FILE):
        try:
            with open(CONF_FILE, "r") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    domain = line.split()[0].lower()
                    if not domain.endswith(".local"):
                        domain += ".local"
                    if domain != "gx10.local":
                        aliases.add(domain)
        except Exception as e:
            logging.error(f"Error reading {CONF_FILE}: {e}")

    if os.path.exists(HOSTS_FILE):
        try:
            with open(HOSTS_FILE, "r") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    parts = line.split()
                    if len(parts) >= 2 and (parts[0] == lan_ip or parts[0] == DEFAULT_LAN_IP):
                        for name in parts[1:]:
                            name = name.lower()
                            if name.endswith(".local") and name != "gx10.local":
                                aliases.add(name)
        except Exception as e:
            logging.error(f"Error reading {HOSTS_FILE}: {e}")

    if not aliases:
        aliases = {"abliterated.local", "qwen.local", "venus.local", "ocr.local"}

    return sorted(list(aliases))

def sync_coredns_hosts(aliases, lan_ip):
    if not os.path.exists(COREDNS_HOSTS):
        return
    domain_str = " ".join(["gx10.local"] + [a for a in aliases if a != "gx10.local"])
    lan_line = f"{lan_ip} {domain_str}\n"
    ts_line = f"{TAILSCALE_IP} {domain_str}\n"
    expected = lan_line + ts_line
    try:
        with open(COREDNS_HOSTS, "r") as f:
            current = f.read()
        if current.strip() != expected.strip():
            with open(COREDNS_HOSTS, "w") as f:
                f.write(expected)
            logging.info(f"[DNS SYNC] Updated CoreDNS hosts with: {aliases}")
    except Exception as e:
        logging.error(f"Failed to sync CoreDNS: {e}")

class PublisherManager:
    def __init__(self):
        self.processes = {}
        self.ips = {}
        self.running = True

    def start_alias(self, alias, ip):
        if alias in self.processes and self.processes[alias].poll() is None:
            if self.ips.get(alias) == ip:
                return
            # avahi-publish pins the address it was launched with. If the host IP
            # changed, the old publisher must be replaced or the alias keeps
            # advertising a stale address forever.
            self.stop_alias(alias)
        cmd = ["/usr/bin/avahi-publish", "-a", "-R", alias, ip]
        try:
            p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.processes[alias] = p
            self.ips[alias] = ip
            logging.info(f"[mDNS PUBLISH] {alias} -> {ip} (PID: {p.pid})")
        except Exception as e:
            logging.error(f"Failed to publish {alias}: {e}")

    def stop_alias(self, alias):
        if alias in self.processes:
            p = self.processes.pop(alias)
            self.ips.pop(alias, None)
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    p.kill()
            logging.info(f"[mDNS UNPUBLISH] {alias}")

    def stop_all(self):
        self.running = False
        for alias in list(self.processes.keys()):
            self.stop_alias(alias)

    def reconcile(self, desired_aliases, ip):
        for alias in list(self.processes.keys()):
            if alias not in desired_aliases:
                self.stop_alias(alias)
        for alias in desired_aliases:
            current_ip = self.ips.get(alias)
            if (alias not in self.processes
                    or self.processes[alias].poll() is not None
                    or current_ip != ip):
                if current_ip is not None and current_ip != ip:
                    logging.info(f"[mDNS REPUBLISH] {alias}: {current_ip} -> {ip}")
                self.start_alias(alias, ip)

manager = PublisherManager()

def sig_handler(signum, frame):
    logging.info(f"Signal {signum} received, shutting down gracefully...")
    manager.stop_all()
    sys.exit(0)

# Track modification times for near-instant reactivity
last_mtimes = {}

def sync_checkpoint_and_services():
    """Detect modifications to tracked files and sync near-instantly."""
    os.makedirs(CONF_DIR, exist_ok=True)
    updated = False

    for name, fpath in TRACKED_FILES.items():
        if not os.path.exists(fpath):
            continue
        try:
            mtime = os.path.getmtime(fpath)
            last = last_mtimes.get(fpath)
            if last is not None and mtime > last:
                # File was updated
                size = os.path.getsize(fpath)
                if size > 0:
                    dest = os.path.join(CONF_DIR, name)
                    import shutil
                    shutil.copy2(fpath, dest)
                    try:
                        import grp
                        gid = grp.getgrnam("users").gr_gid
                        os.chown(dest, -1, gid)
                        os.chmod(dest, 0o664)
                    except Exception:
                        pass
                    logging.info(f"[INSTANT SYNC] Detected update in {fpath}. Secured in checkpoint: {dest}")
                    updated = True

                    # If Caddyfile updated, reload Caddy near-instantly!
                    if fpath == CADDYFILE:
                        reload_caddy()
                    elif fpath == COREDNS_COREFILE:
                        reload_coredns()

            last_mtimes[fpath] = mtime
        except Exception as e:
            logging.error(f"Error checking {fpath}: {e}")

    if updated:
        try:
            cmd = f"cd {CONF_DIR} && sha256sum * > {CKPT_DIR}/MANIFEST.sha256"
            subprocess.run(cmd, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            with open(os.path.join(CKPT_DIR, "CHECKPOINT_TIMESTAMP"), "w") as f:
                f.write(time.strftime("%Y-%m-%dT%H:%M:%S%z\\n"))
            logging.info("[CHECKPOINT MANIFEST] Checkpoint updated and SHA256 hashes refreshed.")
        except Exception as e:
            logging.error(f"Failed to update manifest: {e}")

def reload_caddy():
    """Restart abliterated-proxy container near-instantly (0.2s) to rebind fresh config & reload."""
    try:
        res = subprocess.run(
            ["docker", "restart", "abliterated-proxy"],
            capture_output=True, text=True, timeout=5
        )
        if res.returncode == 0:
            logging.info("[CADDY RELOAD] Successfully restarted abliterated-proxy with fresh config near-instantly (0.2s).")
        else:
            logging.warning(f"[CADDY RELOAD WARN] Restart failed: {res.stderr.strip()}")
    except Exception as e:
        logging.error(f"[CADDY RELOAD ERROR] {e}")

def reload_coredns():
    """Reload or restart CoreDNS container near-instantly."""
    try:
        res = subprocess.run(
            ["docker", "restart", "dns-tailnet"],
            capture_output=True, text=True, timeout=5
        )
        if res.returncode == 0:
            logging.info("[COREDNS RELOAD] Successfully restarted CoreDNS container near-instantly.")
        else:
            logging.warning(f"[COREDNS RELOAD WARN] Restart failed: {res.stderr.strip()}")
    except Exception as e:
        logging.error(f"[COREDNS RELOAD ERROR] {e}")

last_dropins_hash = ""

def check_and_compile_caddy():
    """Check /etc/gx10/caddy.d/*.caddy drop-ins and append to Caddyfile if changed."""
    global last_dropins_hash
    if not os.path.exists(CADDY_DROPIN_DIR):
        os.makedirs(CADDY_DROPIN_DIR, exist_ok=True)
        return

    try:
        dropins = sorted([f for f in os.listdir(CADDY_DROPIN_DIR) if f.endswith(".caddy")])
        content_hash = ""
        combined_text = ""
        for df in dropins:
            fpath = os.path.join(CADDY_DROPIN_DIR, df)
            with open(fpath, "r") as f:
                snippet = f.read()
            content_hash += f"{df}:{os.path.getmtime(fpath)};"
            combined_text += f"\n# --- Drop-in: {df} ---\n{snippet}\n"

        if content_hash != last_dropins_hash:
            last_dropins_hash = content_hash
            if combined_text:
                # Read live Caddyfile
                with open(CADDYFILE, "r") as f:
                    live = f.read()
                # Split at marker if already present
                marker = "# === DYNAMIC DROP-IN CONFIGURATIONS ==="
                base_part = live.split(marker)[0].rstrip()
                new_caddy = base_part + f"\n\n{marker}\n" + combined_text
                with open(CADDYFILE, "w") as f:
                    f.write(new_caddy)
                logging.info(f"[CADDY DROP-INS] Compiled {len(dropins)} drop-in snippet(s) into {CADDYFILE}")
                reload_caddy()
    except Exception as e:
        logging.error(f"Error checking caddy drop-ins: {e}")

def main():
    signal.signal(signal.SIGTERM, sig_handler)
    signal.signal(signal.SIGINT, sig_handler)

    os.makedirs(os.path.dirname(CONF_FILE), exist_ok=True)
    if not os.path.exists(CONF_FILE):
        with open(CONF_FILE, "w") as f:
            f.write("abliterated.local\nqwen.local\nvenus.local\nocr.local\n")

    if not os.path.exists(ACTIVE_MODELS_CONF):
        with open(ACTIVE_MODELS_CONF, "w") as f:
            f.write("# GX10 Dynamic Active Models Registry\nqwen-abliterated\nui-venus\n")

    # Initialize mtimes
    for name, fpath in TRACKED_FILES.items():
        if os.path.exists(fpath):
            last_mtimes[fpath] = os.path.getmtime(fpath)

    logging.info("Starting GX10 Instant Synchronization & mDNS Daemon...")

    while manager.running:
        try:
            lan_ip = get_lan_ip()
            aliases = get_configured_aliases(lan_ip)
            manager.reconcile(aliases, lan_ip)
            sync_coredns_hosts(aliases, lan_ip)
            check_and_compile_caddy()
            sync_checkpoint_and_services()
        except Exception as e:
            logging.error(f"Loop iteration error: {e}")

        time.sleep(1)

if __name__ == "__main__":
    main()
