# Live OCRdocs UI audit — every tab, profile and detail view

`tests/browser/liveAudit.mjs` drives the **live** `http://ocr.local` with the
same Playwright/Chrome used by the browser suite. It is not part of
`test:browser` (that runs against an isolated fixture); run it with:

```powershell
npm run audit:live-ui
# or: node tests/browser/liveAudit.mjs
```

Screenshots and `summary.json` are written under
`%TEMP%\ocr-live-audit\<timestamp>\`. Exit 0 means every check passed, no
unexpected HTTP response and no page/console error (two `/thumb` 404s are the
documented client fallback for PDF-first sources).

## Coverage (2026-12-23)

| Area | Check |
|---|---|
| Global | page loads, title, DGX WORKER `LIVE`, exact 13,710 document count, no critical-review banner |
| Identities | 138 cards render; search filters then clears; layout |
| Identity profile | Tier 1 identity/key details, key identifiers (or explicit empty-key panel), Tier 2, Tier 3 expansion when present, `#source-documents` section, Export All (ZIP) HEAD 200 |
| Profile interactions | copy identifier → `Copied`; side-by-side compare opens, zoomed crop covers the pane, Esc closes; source preview lightbox opens/closes; Review & Approve opens/closes |
| Profile sampling | first, second and last identity profiles render and export |
| Unassigned document | row opens the unassigned-document view; failed job visible honestly |
| Medicare | index renders 24+ rows; search filter; patient detail view and Back to index; Afterpay ID generator marks one record used |
| Copilot | sends `Reply with exactly: PONG` and asserts the **last assistant bubble** contains PONG (not the echoed user text) |
| Mobile 390×844 | Identities, Medicare, Copilot and identity profile render with no page-level horizontal overflow |

## Defects found and fixed by this audit

1. **Side-by-side compare's zoomed crop was black.** The global
   `img { max-width: 100% }` rule is unlayered, so it outranked Tailwind's
   layered `max-w-none`; the zoom image was clamped to the pane width while
   keeping its scaled height, and its offset pushed it off the pane. Fixed with
   an inline `maxWidth: none`; the audit now asserts the zoom image covers the
   pane centre.
2. **OOM killer took the OCRdocs server** under whole-host memory pressure
   (543 MB footprint). Added `OOMScoreAdjust=-500` (managed drop-in + reconciler
   + installer), matching Jingwei.
3. **systemd-resolved stopped answering**, which made every cloud-backed model
   and GitHub fetch fail while LAN names still worked. Added public
   `FallbackDNS` (1.1.1.1 / 8.8.8.8 / Cloudflare v6) through the reconciler; the
   reconcile check now also probes public DNS.
4. **Chat fallback latency/failure:** the active hub model can take ~40 s and
   cloud Hinoki occasionally returns a transient 502. Hub attempts are now
   capped at 20 s (`OCRDOCS_CHAT_HUB_TIMEOUT_MS`) and fast provider failures are
   retried once before the next provider. A PONG round-trip through the UI was
   observed falling through to `provider=hinoki` instead of returning 502.

## Latest result

See the newest `summary.json` under `%TEMP%\ocr-live-audit\`. The final run
after the fixes is recorded in the execution ledger of
`docs/GX10_95_PLUS_EPIC_PLAN.md`.
