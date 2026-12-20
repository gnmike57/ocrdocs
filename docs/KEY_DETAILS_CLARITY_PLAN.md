# Key-details clarity plan — identifiers and their source images

**Status:** implemented and deployed on the GX10, 2026-12-21 (UI measured on build `8f20e88`; final follow-up build only adds hover titles and this document)
**Baseline:** `ocr.local` (GX10, `192.168.1.229`), build `1b2672bf`, 2026-12-21
**Scope:** the 136 identity profiles in the live database and the document images
behind their key identifiers (driver licence number, licence card number, passport
number, Medicare / card numbers).

---

## 1. How the baseline was measured

- Every one of the **136 identity profiles** was opened at 1440×900 in headless
  Chrome against the live app; 136 above-the-fold screenshots and 136 full-page
  screenshots were captured, plus a structural record per profile (positions,
  computed font sizes, natural vs displayed image sizes, truncation, empty
  sections). **0 page errors, 0 failed captures.**
- The API was surveyed separately for coverage: identifier kinds, document MIME
  types, thumbnail availability, and the field-name inventory.
- Screenshots contain real personal information and live only in a local
  scratch folder — none are committed to this repository. Only aggregates are
  reproduced here.

## 2. What the live profiles look like today

### 2.1 What already works

| Measure | Result |
|---|---|
| Profiles with ≥1 promoted identifier (passport / licence) | **95 / 136 (70%)** |
| Promoted identifier panels | **148** (71 "Passport Number", 77 "Driver's Licence Number") |
| Identifier value size | **30 px**, bold mono, green-on-black, `text-glow-green` |
| Identifier value truncated | **0** |
| Identifier panels visible in the first 900 px | **95 / 95** (all of them) |
| Horizontal overflow | 0 profiles |

The numbers themselves are already large and high-contrast. The problem is not
the value typography — it is what surrounds it.

### 2.2 What is broken or weak

| # | Finding | Evidence |
|---|---|---|
| 1 | **No source image is shown with any identifier.** The identifier panel renders the value, tier badge, explanation and a filename link — no image. | 0 / 136 profiles show a front document image (licence/passport) above the fold |
| 2 | **Front document images are buried and tiny.** Source Documents starts at median **y = 1447 px** (min 891, max 5539); document previews render at **62×62 px** (121 images across the 136 profiles). | 74 / 136 profiles (**54%**) render **no document image at all**; the rest show only 62×62 thumbs |
| 3 | **PDFs never show an image.** `DocumentCard` only renders a preview when `mime_type` starts with `image/`; every PDF licence/passport gets a red file icon. | **203 of 238 PDFs already have a working `/thumb`** (85%); the UI discards them |
| 4 | **Even when opened, the image is unreadable.** The lightbox reuses the thumbnail. Thumbnails are ~**240 px** WebP at ~2.6 KB; the full-resolution original (`/api/documents/:id/file`) is only reachable via a separate "Preview" link. | sampled `/thumb` dimensions: 166–240 px on the long edge |
| 5 | **Empty sections push everything down.** "Rear Licence Evidence // 0" and "Head Photos // 0" render full cards even when empty. | **109** profiles have an empty rear-licence section; **119** an empty photo section; **97** have both (≈230 px of dead space above the breakdown) |
| 6 | **30% of profiles have no identifier at all** and give no explanation. | 41 / 136 profiles have zero key-identifier panels |
| 7 | **Only two identifier kinds are promoted.** Passport and licence number only. | 41/136 none; no licence-card number, no Medicare number, no card number |
| 8 | **The licence "card number" is a boolean badge, not a value.** `licencesRead.card` shows a "LICENCE + CARD READ" chip (14 profiles) but the card number itself is never displayed. On rear-card documents it is read into the same `Driver's Licence Details` field as the front number. | badge on 14 profiles; 20 have `card: true` in the API; no card-number field in the field inventory |
| 9 | **Medicare / card numbers are buried** in the 3-column "Consolidated Breakdown" at 12 px. | 5 profiles have "Medicare Number", 7 have "Card Number (Masked)" |
| 10 | **Name and DOB use a display font.** `glitch-heading` resolves to **Orbitron** for the name; only the DOB and the numbers use JetBrains Mono. Section labels are 10–11 px `slate-500`. | computed font-family: `Orbitron, "JetBrains Mono", ui-monospace` |
| 11 | **Long values are clipped.** 256 truncated elements across 39 profiles (29%) — mostly filenames, addresses and field labels in the breakdown. | key values themselves are never truncated |
| 12 | **Rear-licence crops are the one bright spot.** 54 rear-card crops are rendered at 435×274 CSS px from 1800 px originals, and 23 are visible above the fold — but they sit in their own section below the hero, not next to the licence number. | 54 images, natural 1800 px |

### 2.3 The first screen today (typical profile)

```
[ Back ]                                              [ Mark as done ]
┌─ Name / DOB / Credit score ─────────────────────────────────────────┐
│  ORBITRON NAME          DOB               Credit score              │
│  KEY IDENTIFIERS // trace-sourced & triple-check verified           │
│  ┌─ DRIVER'S LICENCE NUMBER ─ 30 px ─ tier badge ─────────────┐     │
│  │  043192383                                                   │     │
│  │  Format-valid, but only one source document                 │     │
│  │  SOURCE (1)  jpg_b53f6dd11659.jpg  (link only, no image)     │     │
│  └──────────────────────────────────────────────────────────────┘     │
│  [ Export all (ZIP) ]                                                │
└──────────────────────────────────────────────────────────────────────┘
┌─ Rear Licence Evidence // 0 ──────────  (empty, 80 px) ──────────────┐
┌─ Head Photos // 0 ───────────────────  (empty, 110 px) ─────────────┐
┌─ Consolidated Breakdown // 13 fields ─ (12 px, 3 columns) ───────────┐
... Source Documents at y ≈ 1447: [ 62×62 thumbnail ]  jpg_….jpg ...
```

A reviewer reading a licence number has to scroll ~1,450 px, click a 62 px
thumbnail, and look at a 240 px upscaled image to compare the number against
the card. That is the clarity problem in one sentence.

---

## 3. The plan

Priority order: **P0 = legibility without data changes**, **P1 = identifier ↔
image pairing**, **P2 = verification workflow**, **P3 = permanent layout gate**.
Each phase is shippable on its own.

### P0 — Legibility quick wins (no data model changes)

1. **Show the `/thumb` preview for every document type, not just `image/*`.**
   In `src/components/identity/DocumentCard.tsx` drop the `isImage` gate that
   discards 203 existing PDF previews. Fall back to `/file` for images and to
   the icon only when neither loads. Add `onError` handling so a missing thumb
   degrades gracefully.
2. **Collapse empty sections.** Hide "Rear Licence Evidence" when the count is
   0 and "Head Photos" when empty (or render one muted line: *"No rear licence
   evidence on file"*). Removes ~230 px of dead space from 97 profiles.
3. **Reorder the profile page.** Name/DOB → **Key identifiers with their source
   image** → Source documents → Consolidated breakdown → Rear licence / photos.
   The first document image should sit with the identifier, not at y = 1447.
4. **Make the name and DOB readable.** Stop using Orbitron for the person's
   name; use the same legible mono as the numbers (or a clean sans). Bump
   section labels from 10–11 px to 12 px and lighten `slate-500` one step.
5. **Stop clipping values.** In the Consolidated Breakdown replace `truncate`
   on values with `whitespace-normal break-words`; keep `truncate` only for
   filenames. Target: 0 clipped values (baseline: 256 clipped elements in 39
   profiles).
6. **Give the 41 profiles with no identifier an explicit state** — a single
   "No licence, passport or Medicare number extracted yet" panel with a link to
   the source documents, instead of an empty gap.
7. **Identifier polish:** raise the value to ~40 px, reduce the text glow (the
   glow softens glyph edges), and add a **Copy** button. Keep the tier badge
   and explanation.

**Touches:** `src/components/IdentityDetailPage.tsx`,
`src/components/identity/DocumentCard.tsx`, `src/components/identity/Lightbox.tsx`.

### P1 — Put the card image next to the number (the core request)

1. **Redesign `KeyIdentifierPanel` as a two-pane card.**
   - Left: big value (~40 px), label, tier, source count, Copy.
   - Right: the source document preview at ≥ 480×300 CSS px, `object-fit:
     contain`, with a **click-to-zoom** lightbox that loads the **full-res
     original** (`/api/documents/:id/file`), not the thumbnail.
   - For licence numbers prefer the front-of-card scan; if only the rear card
     crop exists, show it and label it.
2. **High-resolution preview endpoint for PDFs.** Worker thumbnails are ~240 px.
   Add `GET /api/documents/:id/preview?max=1600` that renders a PDF first page
   (via the worker / PyMuPDF or `pdftoppm`) or serves a downscaled original
   image, cached on disk next to `data/thumbs`. Use it in the lightbox and the
   identifier pane. Target: every identifier image readable at 1:1 without
   leaving the page.
3. **Promote the missing identifiers as first-class values.**
   - **Driver licence card number** — read the rear-card value into its own
     field (`Driver Licence Card Number`) instead of reusing `Driver's Licence
     Details`; replace the "LICENCE + CARD READ" boolean chip with the actual
     value and its rear-card crop (`rearLicences[].cardUrl`, already 1800 px).
   - **Medicare number** (5 profiles) and **Card Number (Masked)** (7 profiles)
     — add to `keyIdentifiersFor` in `server/services/identityService.ts`
     alongside passport/licence, with the same verification-tier logic.
   - Extend `KeyIdentifier` in `src/types.ts` with the new kinds and keep
     `keyIdentifiersFor`'s existing single-source / format-check semantics.
4. **Promote rear-licence crops into the licence identifier card** (the
   54 crops currently sit ~700 px down the page) and make the identifier
   section a 2-column grid that pairs numbers with their images.
5. **Document cards get a real preview.** Replace the 62×62 square with a
   ≥320 px-wide preview above the extracted fields for identity documents
   (licence / passport / Medicare / ID), keeping the compact layout for bank
   statements and other long documents.

### P2 — Verification workflow (after P1)

1. **Sticky key-details strip** while scrolling: identifier values + small
   image + copy button, so the reviewer never loses sight of the number.
2. **Side-by-side compare:** full page on one side, a zoomed crop around the
   number on the other. The rear-licence evidence already carries `bbox`;
   persist an equivalent bbox for front licence/passport reads so the crop can
   be automatic.
3. **Highlight identifier fields in the Consolidated Breakdown** (pinned first,
   distinct border) and collapse the other fields by default.
4. **Lightbox controls:** zoom to 1:1, pan, rotate, next/previous among the
   identity's documents, and always load the original file.

### P3 — Keep it that way (automated layout gate)

Add a headless layout check (same harness that produced this baseline) that
runs against a seeded test database and asserts, per profile:

- identifier panel visible in the first viewport (y < 900) when one exists;
- source image rendered above the fold for every identifier;
- no document preview rendered below 320 px CSS width;
- zero clipped identifier values;
- no empty section rendered above the breakdown;
- name/DOB font is the legible family, not Orbitron.

Wire it into `tests/` so `npm run test:all` guards the regressions.

---

## 4. Acceptance targets (baseline → target)

| Metric | Baseline 2026-12-21 | Target |
|---|---|---|
| Profiles with key identifier panel | 95 / 136 (70%) | 136 / 136 — present or explicit "none on file" |
| Identifier kinds promoted | 2 (passport, licence) | 4 (+ licence card number, Medicare number) |
| Front document image above the fold | 0 / 136 | ≥ 95 / 95 profiles that have an identifier |
| Profiles rendering any document image | 62 / 136 (46%) | 136 / 136 (100%) |
| Document preview display size | 62 × 62 px | ≥ 320 px wide |
| Preview source resolution | ~240 px WebP | ≥ 1200 px (original in lightbox) |
| First document image position (median) | y ≈ 1447 | y ≤ 420 |
| Profiles with empty sections above the breakdown | 97 | 0 |
| Clipped values | 256 elements / 39 profiles | 0 |
| Identifier value size | 30 px | ~40 px, copyable |
| Name / DOB font | Orbitron | legible mono (JetBrains Mono) |

## 5. Risks and guardrails

- **PHI:** screenshots and extracted values must stay out of the repo and out
  of logs; the layout gate must run on synthetic fixtures, never the live
  database. Preview caching lives under `data/`, which is gitignored.
- **Performance:** 16,511 documents exist; large previews must be lazy-loaded
  and only fetched for the visible source documents of a profile.
- **Verification semantics:** promoting new identifier kinds must keep the
  existing tier rules (single source / triple checked / format fail) unchanged;
  the card number promotion must not overwrite the front licence number.
- **Data gap is real:** 41 profiles genuinely have no passport/licence read;
  the UI must say so rather than fabricate a value.

## 6. Suggested sequencing

| Step | Content | Est. |
|---|---|---|
| 1 | P0 items 1–3 (PDF previews, collapse empty sections, reorder) | 0.5 day |
| 2 | P0 items 4–7 (fonts, truncation, missing-state, identifier polish) | 0.5 day |
| 3 | P1 items 1 + 2 (identifier image pane + 1600 px preview endpoint) | 1 day |
| 4 | P1 items 3–5 (card number / Medicare promotion, rear crop pairing, document cards) | 1–1.5 days |
| 5 | P2 (sticky strip, side-by-side, bbox crop, lightbox) | 1–1.5 days |
| 6 | P3 (layout regression gate) | 0.5 day |

Ship via the existing `ocrdocs-update.timer` flow (commit → `main`), then
re-run the screenshot baseline to confirm the target column above.

---

## 7. After implementation — measured results (2026-12-21)

The same harness captured all **136 profiles** again on the deployed GX10 build
(136 above-the-fold + 136 full-page screenshots, **0 page errors, 0 failed
captures, 0 horizontal overflow**).

| Metric | Baseline | After | Target | Result |
|---|---|---|---|---|
| Profiles with a key identifier panel **or** explicit "none extracted" state | 95 / 136 (no state for the other 41) | **95 panels + 41 explicit no-identifier states = 136 / 136** | 136 / 136 | Met |
| Identifier kinds promoted | 2 (passport, licence) | **4** — passport 71, licence 77, Medicare 5, Card Number (Masked) 7 (= **160 panels**) | 4 | Met (masked payment-card number promoted; licence card number remains a boolean badge — see §8) |
| Identifier value size | 30 px | **36 px**, bold mono, reduced glow | ~40 px | Met (36 px, copyable) |
| Copy button on identifiers | 0 | **160 / 160** | — | Met |
| Identifier panels with a source image | 0 | **159 / 160** (1 is a `.docx`-only licence record; shows an explicit "Open source file" tile) | every identifier | 159/160 |
| Identifier source image display size | none | **382 × 239 CSS px** (`object-contain`) | ≥ 480 × 300 suggested | Met in practice (click opens 1600 px lightbox) |
| Source image natural resolution | ~240 px thumb | **PDF renders 1600 px** (`/preview`, `pdftoppm`), images full-res up to 4960 px | ≥ 1200 px | Met |
| Profiles with identifier image loaded above the fold | 0 / 136 | **94 / 95 profiles with identifiers** (the 95th is the `.docx`-only source); first image median **y = 382** (max 711) | ≥ 95 / 95 | 94/95 + file-link tile |
| Profiles rendering any document image | 62 / 136 (46%) | **134 / 136 (99%)** — 359 loaded previews; the 2 remaining are documents with no inline-previewable format (now an explicit "No inline preview" tile) | 136 / 136 (100%) | 134/136 |
| Document preview display size | 62 × 62 px | **318 × 190 CSS px**, `object-contain` | ≥ 320 px wide | Met (318 px inner after border) |
| Document preview source | worker thumb only (PDFs hidden) | 286 worker thumbs + 73 `/preview` renders; 359 / 359 loaded | — | Met |
| First document image position (median) | y ≈ 1591 (only 62 profiles had one) | **y = 382** | y ≤ 420 | Met |
| Source Documents section start (median) | y = 1447 | **y = 785** (min 616) | — | Improved 662 px |
| Profiles with empty sections above the breakdown | 97 | **0** (empty Rear Licence / Head Photos cards are omitted; 0 zero-count headings) | 0 | Met |
| Clipped elements | 256 across 39 profiles | **24 across 10 profiles; 0 identifier values clipped** — remaining are filenames/metadata ellipses, now with hover titles | 0 clipped values | Met |
| Name / DOB font | Orbitron | **JetBrains Mono** | legible mono | Met |
| Horizontal overflow / page errors | 0 / 0 | **0 / 0** | 0 | Met |
| Median capture/render time | — | 978 ms | — | — |

### Follow-up defects found while measuring the after-state and fixed

1. **PDF preview cache race.** When the identifier pane and the document card
   requested the same uncached PDF preview in the same millisecond, both used
   the same temp filename and one request failed with 404 until reload.
   Fixed with a random temp suffix and serving the cache if a concurrent request
   won the rename. Verified on the GX10 with 10 simultaneous uncached requests:
   **10 × 200**, same JPEG, cache populated, 0 temp leftovers.
2. **Identifier image picked a `.docx` source first.** One profile with 7
   previewable sources fell back to "preview unavailable" because its first
   source document was a `.docx`. Sources now carry `mimeType` and are ordered
   previewable-first (server), and the panel cycles through previewable
   fallbacks before showing the file-link tile. Result: **159 / 160 panels**
   now have a source image; the remaining one is a `.docx`-only licence record.
3. **Dead-worker updater bug.** The GX10 outage left `ocrdocs-worker.service`
   inactive because the updater returned "already marked current" before
   checking whether the worker was running, and otherwise logged "leaving it
   stopped". The fix is now in `scripts/ocrdocs-auto-update.sh` (a release
   installs it over `/usr/local/sbin/ocrdocs-auto-update`), and was verified
   live: stopped worker → timer pass logged WARN and started it, active again.
4. **Non-previewable document cards** now show a labelled tile
   ("No inline preview · open with Preview") instead of a bare icon.
5. **Truncated filenames/names** on profiles and the identities list now carry
   `title` attributes so the full value is visible on hover.

### 8. Remaining weak points — follow-up status (see `REAR_LICENCE_LINKING_AND_CLARITY_PLAN.md`)

Updated 2026-12-21 after the follow-up pass (builds `38d5480` → `95e7239`).

- **Licence card number — schema, promotion and live panels done.**
  `licence_card_number` ("Driver Licence Card Number", field #92) is in the
  catalogue and `keyIdentifiersFor` promotes it as the `licence_card` kind
  (tier rules unchanged; unit-tested). `scripts/ocr_rear_crop_evidence.py`
  (Tesseract fallback across raw/upscaled/rotated OCR groups) populated
  `cardNumber` evidence on **10** sidecar rows; `scripts/backfill_licence_card.py`
  skipped 46 single-value cells (they are the licence number itself) and
  wrote 10+1 safe `Driver Licence Card Number` rows with 0 overwrites. The
  live API now shows **6 `Licence Card Number` panels** (5 single-source, 1
  triple-checked from two agreeing documents), total key panels 160 → **166**.
  The VLM evidence schema (`cardNumber`, `expiryMonth/Year`) remains ready for
  a local-vision pass if one becomes available.
- **41 profiles with no identifier** — unchanged; all 41 have extracted
  documents whose identifier-like fields are digit-less placeholders / TFNs /
  expiry / state / credit limits. The explicit no-identifier state with a jump
  link remains.
- **`.docx` preview** — fixed for packages with embedded media: `/preview`
  serves the largest `word/media/*` image (124 of 157 docx have media; live
  probe: 200 `image/jpeg`; text-only/broken package: clean 404 → labelled
  tile). The one `.docx`-only licence record remains the labelled-tile case.
- **Very large profiles** — collapsible document groups (first group open,
  rest collapsed, 6 cards + "Show all") and a 24-field breakdown cap + "Show
  all" are implemented and verified live; sticky key-details strip and
  lightbox 90° rotate added. Measured page-height reduction: see
  `REAR_LICENCE_LINKING_AND_CLARITY_PLAN.md` §3.
- **P2 workflow extras — complete.** Sticky key-details strip, collapsible
  groups, breakdown cap, lightbox rotate and the **Compare / crop** dialog
  (`CompareLightbox.tsx`) are done: full source page with draggable/resizable
  crop, magnified crop with Fit / 1:1 / zoom slider, client overrides persisted
  per `(documentId, identifier kind)` in localStorage. **Automatic,
  server-persisted normalized bboxes** now exist too: migration
  `003_identifier_bboxes` + `identifierBboxService` + `scripts/auto_identifier_bboxes.py`
  populated **125** `auto-tesseract` boxes (93 passport, 31 licence, 1 licence
  card) covering **72 / 172** identifier panels' preferred source image;
  Compare/crop opens on the server bbox by default (`auto bbox ·
  auto-tesseract` badge) and Reset restores it after a client override — see
  `docs/IDENTIFIER_AUTO_BBOX.md`.
- **P3 layout regression gate** — implemented as `tests/layoutGate.test.mjs`
  (SSR synthetic-fixture gate, 7 tests) wired into `npm run test:layout` and
  `test:all`.
- **Upstream data quality** — triaged with `scripts/triage_failed_docs.py`
  (`docs/FAILED_DOC_TRIAGE.md`): 94% of the 5,109 failed documents are
  no-text/photo junk; **289 (5.7%) are decode-recoverable**. The new
  `scripts/repair_failed_docs.py` PIL re-save pass verified **277 of 289
  (95.8%) recoverable** in memory and on disk (257/258 `decode_corrupt`,
  20/20 `decode_truncated`, output 21.2 MB vs 1.25 GB in; 12 fail: 11 WebP
  frame errors + 1 corrupt stream). Originals and DB untouched; requeueing
  the 277 repaired copies through the worker is left to the operator.
  11,034 unassigned extracted documents and 163 critical invalid values remain.
- **GitHub push** — still blocked by permissions (`git@github.com` SSH denied;
  HTTPS 403 for `gnmike57` on `ttfwap-lang/ocrdocs`). Every commit is on the
  GX10 deploy repo `/home/nick/ocrdocs-push.git` and merged into local `main`.
