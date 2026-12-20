# Key-details clarity plan — identifiers and their source images

**Status:** proposal (baseline measured, no UI code changed yet)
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
