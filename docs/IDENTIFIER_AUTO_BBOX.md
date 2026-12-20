# Automatic, server-persisted identifier bboxes + default crop

**Status:** implemented, tested and deployed on the GX10, 2026-12-21
**Code build:** `587ec7f` (docs-only commit on top is the deployed tip, code-identical)
**Scope:** server-persisted normalized bounding boxes for front identifier
values (`passport`, `licence`, `licence_card`, `medicare`, `card`) on their
source page images, used as the default crop region in the Compare/crop view,
with the reviewer's client override still taking precedence.
**Privacy:** all figures are aggregates. No patient names, DOB values, document
numbers, filenames or other PHI are recorded here.

---

## 1. What was implemented

### 1.1 Persistence — `identifier_bboxes` table (migration 003)

`server/db/migrations/003_identifier_bboxes.ts` (runs on boot, safe everywhere):

| Column | Meaning |
|---|---|
| `document_id`, `identifier_kind`, `canonical_value` | primary key matching `KeyIdentifier` source entries (e.g. a passport number canonical value on one source document) |
| `x`, `y`, `w`, `h` | normalized 0..1 region of the identifier on the page image the UI displays (`/api/documents/:id/preview`: PDF page 1 render or the original image; same aspect ratio) |
| `source` | generator label (`auto-tesseract`; future generators can add their own) |
| `confidence` | average OCR word confidence (0..100) when available |
| `updated_at` | generation timestamp |

`server/services/identifierBboxService.ts` validates reads
(`sanitizeIdentifierBBox` rejects non-finite/zero-size/negative/out-of-image
boxes) and exposes `lookup(documentId, kind, canonicalValue)` / `count()`.
`server.ts` creates the service and passes it into
`createIdentityService(...)`; `keyIdentifiersFor` attaches the stored box to
each matching `KeyIdentifier.sources[]` entry as:

```json
{ "documentId": "...", "filename": "...", "mimeType": "application/pdf",
  "bbox": { "x": 0.4373, "y": 0.7531, "w": 0.0178, "h": 0.1258 },
  "bboxSource": "auto-tesseract" }
```

Both server (`server/services/identityService.ts`) and client
(`src/types.ts`) `KeyIdentifier.sources` types carry the optional `bbox` and
`bboxSource`.

### 1.2 Automatic generator — `scripts/auto_identifier_bboxes.py`

Local, privacy-preserving (images never leave the GX10). Steps per run:

1. Enumerate every previewable `KeyIdentifier.sources[]` pair from the live API
   (`273` pairs across `242` documents: passport 123, licence 122, licence_card
   13, Medicare 7, card 8).
2. Render the source once at high resolution (PDF page 1 via `pdftoppm`
   `-scale-to 2600`; images via Pillow, EXIF-transposed, max side 2600,
   autocontrast grayscale). Run Tesseract TSV word boxes (psm 3 / 11 / 6).
   For each identifier, match the canonical letters+digits or its digits
   (≥ 6 digits) in a line of OCR words with OCR confusable normalization; the
   matched word group yields the padded normalized bbox + mean word confidence.
3. For pairs Tesseract cannot find, optionally fall back to the local Ollama
   vision model (`qwen2.5vl:latest`, JSON schema grounding). A VLM box is only
   accepted when Tesseract re-reading the proposed crop region contains the
   identifier text again.
4. Persist `(document_id, identifier_kind, canonical_value) -> x,y,w,h,source,
   confidence`; dry-run by default, `--apply` writes inside a transaction;
   aggregate-only JSON output. Re-runnable/idempotent (`INSERT ... ON CONFLICT
   DO UPDATE`).

### 1.3 UI — default crop region with client override

`src/components/identity/CompareLightbox.tsx`:

- New props `defaultBbox?: {x,y,w,h} | null` and `defaultBboxSource?: string`.
- `loadCropBBox(documentId, identifierKind, fallback)` now uses the validated
  server bbox as `fallback` when no localStorage override exists; new
  `readSavedCropBBox` reports the saved override.
- Crop origin state (`client` | `server-auto` | `default`) is shown in a badge
  (`data-testid="crop-origin"`, `data-crop-origin="..."`): `auto bbox ·
  auto-tesseract`, `client override`, or `default centre`.
- Editing the crop persists the reviewer override in localStorage (same key as
  before) and switches the badge to `client override`; reopening restores the
  override. **Reset crop** clears the override and restores the server automatic
  bbox (or the centred default when no server box exists).
- `KeyIdentifierPanel` passes `defaultBbox={primary.bbox ?? null}` and
  `defaultBboxSource={primary.bboxSource}` to the dialog.

## 2. Measured live on `ocr.local` (build `587ec7f`)

Auto script run on the GX10 (670.5 s, `--apply --workers 4`):

```json
{
  "mode": "apply",
  "pairs": 273,
  "kind_passport": 123, "kind_licence": 122, "kind_licence_card": 13, "kind_medicare": 7, "kind_card": 8,
  "tesseract_matched": 125,
  "tesseract_kind_passport": 93, "tesseract_kind_licence": 31, "tesseract_kind_licence_card": 1,
  "tesseract_psm_3": 110, "tesseract_psm_11": 12, "tesseract_psm_6": 3,
  "no_tesseract_tess_no_match": 148,
  "vlm_attempted": 148, "vlm_found": 41, "vlm_not_found": 107, "vlm_verify_failed": 41,
  "rows_to_write": 125, "rows_written": 125,
  "elapsed_s": 670.5
}
```

- **125 automatic bboxes persisted**, all `source='auto-tesseract'`; the VLM
  fallback proposed 41 boxes but **0 passed the crop re-read verification**, so
  none were stored (guard working as intended).
- Live API coverage over all profiles (172 identifier panels, 281 source
  entries):

| Measure | Count |
|---|---|
| Source entries with an automatic bbox | **125 / 281** |
| By kind (sources) | passport 93 / 128, licence 31 / 124, licence_card 1 / 14, Medicare 0 / 7, card 0 / 8 |
| Panels with a bbox on any source | **82 / 172** (passport 55/71, licence 26/77, licence_card 1/12) |
| Panels whose **first/preferred source** has the automatic bbox | **72 / 172** (passport 51/71 = 72%, licence 21/77 = 27%) |
| DB rows | 125 (`auto-tesseract` 125) |

Unmatched pairs remain on the centred default crop (no guessed box).

### Live Playwright verification (`ocr.local`, build `587ec7f`)

Probe opened a profile with a first-source passport bbox and a profile without
one:

| Check | Result |
|---|---|
| Bbox panel Compare/crop initial badge | `data-crop-origin="server-auto"`, text `auto bbox · auto-tesseract` |
| Initial selection coordinates | left/top/height exactly match the server bbox (`43.733% / 75.308% / 12.577%`); width is clamped up to the 4% minimum crop size (server box width 1.783%) |
| Client override (keyboard nudge) | origin switches to `client`, left moves `43.733% → 44.733%` |
| Reopen dialog | `client override` persists at `44.733%` |
| Reset crop | origin returns to `server-auto`, left back to `43.733%` |
| Panel without a server bbox | origin `default`, text `default centre` |
| Page errors | **0** |

## 3. Tests

- `tests/identifierBbox.test.mjs`:
  1. `identifierBboxService` validation rejects out-of-bounds/zero/NaN/null
     boxes and accepts a valid normalized box.
  2. `CompareLightbox` helpers: no saved override → server bbox returned as
     default; saved client override wins; `clearCropBBox` restores the server
     bbox; without a server bbox → `DEFAULT_CROP_BBOX`; malformed fallback
     safe.
  3. Real Express + SQLite API test: migration creates `identifier_bboxes`;
     inserting a valid row is exposed on `/api/identities/:id` as
     `sources[0].bbox` + `bboxSource`; updating the row to an out-of-bounds box
     makes the bbox disappear (never exposed).
- `tests/python/test_auto_identifier_bboxes.py`: synthetic TSV word-box test
  for exact token, spaced/confusable digits, absent identifier, and VLM bbox
  validation.
- `tests/layoutGate.test.mjs` still passes (7/7) with the compare control.

Run locally: `node --test tests/identifierBbox.test.mjs tests/layoutGate.test.mjs`
→ **10/10 pass**, exit 0; `python -m pytest --noconftest -q
tests/python/test_auto_identifier_bboxes.py` → **3 passed**; `npx tsc --noEmit`
clean.

## 4. Remaining limits / follow-ups

- Coverage is partial (125/281 source entries; 72/172 panels have a first-source
  bbox). Improving licence photo OCR (e.g. rotation/segmentation pre-processing
  or a verified VLM grounding prompt) would raise licence coverage.
- The root and server bbox is normalized to the source page image; the UI
  enforces a minimum 4% crop size, so very narrow boxes (e.g. vertical passport
  MRZ digits) are widened to 4% width.
- Client overrides live in browser localStorage, as before; server rows are
  regenerated/refreshed by re-running `scripts/auto_identifier_bboxes.py`.
- 9 rear-licence rows remain unassigned (no unique evidence), 41 profiles still
  have no identifier, and GitHub push remains permission-blocked; the GX10
  deploy channel is current.
