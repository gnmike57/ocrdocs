# GX10 network access — OCRdocs and Jingwei (verified 2026-12-23)

Scope: every supported way a user or device reaches the two GX10 services.
This records what was **measured**, not what was intended.

## Verified access matrix

| From | URL | Result |
|---|---|---|
| Windows workstation (LAN 192.168.1.210) | `http://ocr.local/api/health` | 200 |
| Windows workstation (LAN) | `http://192.168.1.229/api/health` | 200 |
| Windows workstation (LAN) | `http://hack.local/api/health` (Jingwei) | 200 |
| Windows workstation (Tailscale) | `http://gx10:3000/api/health` | 200 |
| Windows workstation (Tailscale) | `http://100.67.13.78:3000/api/health` | 200 |
| GX10 host | `http://127.0.0.1:3000/api/health` | 200 |
| GX10 host | `http://hack.local/api/health` | 200 (autonomy `degraded`/healthy reported as-is) |

Ports: OCRdocs `3000` (and `80` via Caddy for `ocr.local` / the LAN IP);
Jingwei `8787`. HTTP-only on LAN and Tailscale is the standing decision.

### Addressing rules

- **LAN:** browse `http://ocr.local` (mDNS) or `http://192.168.1.229`.
  `ocr.local` is also aliased in the workstation hosts file as a fallback,
  because Windows mDNS resolution is unreliable when NordVPN is connected.
- **Tailscale / extended network:** browse `http://gx10:3000` (MagicDNS) or
  `http://100.67.13.78:3000`. Port `80` on the Tailscale IP belongs to the
  older `pdfsurgeon` catch-all vhost; use `:3000` for OCRdocs.
- **Off-LAN without Tailscale:** the LAN IP is not routable; use Tailscale.

## Two defects found and fixed

1. **mDNS published the VPN address.** `/opt/gx10_sync_daemon.py` chose its
   advertise address with a UDP probe to `1.1.1.1`, which NordVPN policy
   routing sent out `nordlynx`, so every alias advertised `10.5.0.2` — an
   address plain LAN clients cannot reach. `gx10.local` only worked because
   Avahi's own hostname record used the LAN interface. The daemon now reads
   `src` from `ip -4 route show default` (LAN `192.168.1.229`) and rejects
   `127.*` / `10.5.*` fallbacks. All aliases resolve to `192.168.1.229`
   again (`avahi-resolve -4 -n ocr.local`).
2. **Plain-IP HTTP returned 404.** Caddy only had a `http://ocr.local` vhost,
   so `http://192.168.1.229/` fell through to the `pdfsurgeon` `:80`
   catch-all. A `http://192.168.1.229` vhost now mirrors the OCR vhost
   (same CORS allow-list, same `127.0.0.1:3000` upstream). The Tailscale IP
   is intentionally left with `pdfsurgeon` on port 80; OCR is on `:3000`.

## Firewall

UFW allows `3000/tcp` and `80/tcp` from `192.168.0.0/16`, `100.64.0.0/10`
(Tailscale) and `10.0.0.0/8`; `22/tcp` from the same ranges. No change was
needed for the verified matrix.

## Reproduce the checks

```bash
# on GX10
avahi-resolve -4 -n ocr.local
avahi-resolve -4 -n hack.local
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/health
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.1.229/api/health
curl -s -o /dev/null -w '%{http_code}\n' http://hack.local/api/health
```

```powershell
# on a LAN/Tailscale workstation
curl.exe -s -o NUL -w '%{http_code}' http://ocr.local/api/health
curl.exe -s -o NUL -w '%{http_code}' http://gx10:3000/api/health
```

## Residual risk

- mDNS is a single A record per name; clients on a different subnet (hotspot
  `10.42.0.0/24`, for example) need DNS or Tailscale rather than mDNS.
- `gx10.local` is not resolvable from every Windows client while NordVPN is
  connected; the hosts-file fallback covers this workstation, not arbitrary
  clients.
- The Tailscale port-80 catch-all remains owned by `pdfsurgeon`; adding an
  OCR root there would require changing that vhost's host matching.
