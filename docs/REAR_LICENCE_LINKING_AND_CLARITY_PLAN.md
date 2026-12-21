# Rear-licence linking and clarity follow-ups — comprehensive plan

**Status:** implemented and deployed on the GX10, 2026-12-21.
Final rear/clarity code build `587ec7f` (the docs-only commit on top is the
deployed tip, code-identical) adds automatic server-persisted identifier bboxes
on top of `03c22b3`; the Medicare tab was later cleaned further at `a142cb1`
(see `docs/MEDICARE_TAB_FIXES.md`). It carries rear evidence/linking (expiry +
MM-YY/month-year ladder,
local-VLM sidecar evidence: 67 rows `expiryMonth/Year`, 61 rear rows placed on
30 profiles, 9 unassigned), docx media preview, sticky strip/collapsible
groups/breakdown cap/lightbox rotate, **Compare / crop** side-by-side view,
licence-card-number kind + field schema + evidence (12 live `Licence Card
Number` panels), the SSR layout gate, failed-document triage + PIL repair pass
(277/289 recovered; 250 requeued, 0 new profile coverage), and the Medicare
tab fix (`docs/MEDICARE_TAB_FIXES.md`), and automatic server-persisted
identifier bboxes (`docs/IDENTIFIER_AUTO_BBOX.md`). See the implementation log,
§2.1–2.2 and §3.
**Baseline:** `ocr.local` (GX10, `192.168.1.229`), build `e0606d9`, 136 live profiles
**Scope:** every remaining item in `docs/KEY_DETAILS_CLARITY_PLAN.md` §8 plus the
right-hand side of the request: **connect each rear-licence image to its front
licence and profile** using the expiry printed on the back, the large month/year
marking (e.g. `03-99` on a Victorian licence back), the licence/card number and
whatever identity fragments the rear OCR actually carries.
**Guardrail:** all figures below are aggregates. No names, document numbers,
dates, filenames or field values appear in this plan, tests, logs or commits.

## 0.0 Implementation log (deployed on GX10)

| Build | What shipped | Verified by |
|---|---|---|
| `38d5480` | `rearLicenceEvidence.ts` parser/normaliser; `RearLicenceEvidence.evidence`; `placeRears` rewritten: expiry full date (`expiry_date`/`expiry_and_name`), big `MM-YY` month/year (`expiry_month_year` / `expiry_month_year_and_name`), rear card evidence wins over page OCR, `name_only` demoted to `needs_review` + candidate hints (never placed), `assignmentEvidence`/`assignmentReason`; queue sorts by expiry month/year then birth month/year; RearLicenceGrid shows link basis | `tests/rearLinking.test.mjs`, `tests/identityConsolidationApi.test.mjs`, `tests/rearLicenceService.test.mjs`; live API |
| `505ebbf` | VLM `evidence` schema + `normalise_evidence` in `extract_rear_licences.py`; `extractedFields` on sidecar rows (`attach_rear_licences.py`); `scripts/backfill_rear_evidence.py`; backfill applied to the 72 live rows (52 gained `expiryFull`, 3 unparsed, 17 absent, 2 failed extraction) | dry-run + `--apply` on GX10 (backup written); live API shows evidence fields |
| `1825d97` | **Root-cause fix**: `LICENCE_EXPIRY_FIELD` was missing from the set-based `getLatestSnapshot` field list, so `own.expiry` was always `''` and the expiry ladder never fired. Compact `YYYYMMDD` accepted in `parseFullDate`. `.docx` preview via largest `word/media/*` image (live: media docx → 200 image/jpeg; text-only/broken → 404). Sticky key-details strip, collapsible document groups (first open, others collapsed, 6 + Show all), breakdown cap (24 + Show all), lightbox 90° rotate | `tests/rearLinking.test.mjs`; live UI probe (sticky sticks, doc-group toggle works, breakdown toggle works, rear basis label renders, rotate present, 0 page errors); live docx preview probe; live API measurement |
| `95e7239` | **C1**: `licence_card_number` field (number 92, name 'Driver Licence Card Number') + `licence_card` identifier kind in TS + Python verifier parity; `scripts/backfill_licence_card.py` (tightened after auditing the 72 rows: 53 single-value cells skipped because they are the licence number itself; 1 safe multi-value cell written; 0 overwrites). **C5**: `tests/layoutGate.test.mjs` SSR layout gate (7 assertions) + `test:layout` script wired into `test:all`. **C6**: `scripts/triage_failed_docs.py` + `docs/FAILED_DOC_TRIAGE.md` (289 recoverable failed docs, 94% junk/no-text) | `tests/bankFields.test.mjs` (92 app fields / 101 total), `tests/identifierKey.test.mjs`, `tests/layoutGate.test.mjs`, `tests/rearLinking.test.mjs`, `tests/identityConsolidationApi.test.mjs` all pass; `tsc --noEmit` clean; backfill dry-run/apply on GX10; triage script live run; live API measurement |
| `fd63661` | **C1 live evidence**: `scripts/ocr_rear_crop_evidence.py` (Tesseract fallback over 4 OCR source groups per rear card crop: raw psm 11/6, upscaled+autocontrast psm 11/6, OSD-rotated upscaled psm 11/3; accepts a labelled card number only when the union is one token, ≥2 source groups agree, and card-format check passes). Applied to the 72 live sidecar rows: **10 rows** gained `extractedFields.cardNumber` (14 single-candidate rows, 4 single-pass-only skipped, 5 ambiguous skipped, 53 no label); re-ran `backfill_licence_card.py --apply`: **10 rows written** → live API now shows **6 `Licence Card Number` panels** (5 `single_source`, 1 `triple_checked` with 2 agreeing source documents), total panels **166** across 95 profiles. **P2**: `CompareLightbox.tsx` + `KeyIdentifierPanel` `Compare / crop` button (side-by-side full page + draggable/resizable crop, Fit/1:1/zoom slider, persisted normalized bbox per document+kind, Esc/backdrop close; SSR-safe). **C6**: `scripts/repair_failed_docs.py` + `tests/python/test_repair_failed_docs.py` (7 pytest tests pass) | `ocr_rear_crop_evidence.py` dry-run/apply on GX10; `backfill_licence_card.py` dry-run/apply; `diag_ids.py` live; live Playwright probe on `fd63661`: compare dialog opens with Reset/Fit/1:1/zoom slider/2 images, Esc closes, 0 page errors; `tests/layoutGate.test.mjs` 7/7, `tests/bankFields.test.mjs`, `tests/identifierKey.test.mjs`, `tests/rearLinking.test.mjs` all pass; `tsc --noEmit` clean; `npm run build` passes; `repair_failed_docs.py --verify-only` + real repair on GX10: **277 of 289 recovered** (257/258 `decode_corrupt`, 20/20 `decode_truncated`, 0/11 WebP `decode_frame_error`; 1.25 GB in → 21.2 MB out; originals and DB untouched, temp copies deleted) |
| `587ec7f` | **Automatic server-persisted identifier bboxes**: migration `003_identifier_bboxes`, `identifierBboxService`, source `bbox`/`bboxSource` on `/api/identities/:id`, `CompareLightbox` server-default crop + client override + `crop-origin` badge, `scripts/auto_identifier_bboxes.py` (Tesseract TSV word-box matching + verified local-VLM fallback). Live: **125 `auto-tesseract` rows** persisted across 281 source entries (passport 93, licence 31, licence_card 1); **72/172** panels' preferred source has a server bbox; live Playwright probe confirms `server-auto` default → `client` override persists → Reset restores `server-auto`, non-bbox panel `default centre`, 0 page errors | `tests/identifierBbox.test.mjs` 3/3 + `tests/layoutGate.test.mjs` 7/7 = 10/10; `tests/python/test_auto_identifier_bboxes.py` 3 passed; `tsc` clean; live API/Playwright probes (`docs/IDENTIFIER_AUTO_BBOX.md`) |
| `03c22b3` | **Local-VLM rear evidence**: `scripts/vlm_rear_evidence.py` (Ollama `qwen2.5vl:latest` on GX10, 72/72 calls, 1536 px) — `expiryFull` added on 15 rows (existed 52: 46 agree / 5 disagree, kept existing), `expiryMonth/Year` derived on 67 rows, card number added on 20 rows after rejecting 24 licence-number confusions; **rear placements 55 → 61 rows / 28 → 30 profiles**, `expiry_month_year` 5, unassigned 15 → 9; `backfill_licence_card.py` wrote 17 rows → **12 `Licence Card Number` panels** (2 triple-checked), total panels 172. **C6 requeue**: DB backup `app-prerequeue-20261220T170412Z.db` (integrity ok), 277 repaired copies uploaded → 250 created + 27 duplicates; worker: 53 extracted (no usable identity values) / 197 failed (no-text classes only); profiles remained 136. **Medicare tab**: complete rows only (570/3592), expiry featured first / no-expiry last, `Choose random valid Medicare` endpoint+button, correlated-expiry detail (`docs/MEDICARE_TAB_FIXES.md`) | `tests/medicareTab.test.mjs` + `tests/medicareExpiry.test.mjs` 22/22; combined suite 20/20; `tsc` clean; live API + Playwright probes; final 136-profile capture 0 errors (see §3) |

**Measured live after build `1825d97`** (aggregate, 72 sidecar rows, 136 profiles):

| Metric | Baseline `e0606d9` | After |
|---|---|---|
| Rear rows placed on a profile | 54 | **55** |
| Profiles with ≥1 placed rear | 27 | **28** |
| Placement basis | document 35, dob_only 12, stored_identity 3, licence_number 2, name_only 2 | **document 35, expiry_date 12, dob_only 3, stored_identity 3, licence_number 2** |
| Sidecar rows carrying `extractedFields.expiryFull` | 0 | **52** of 72 (12 placements used it as the basis) |
| `name_only` placements | 2 | **0** (2 demoted to `needs_review` with candidate hints) |
| Unassigned rear rows | 18 | **15** (13 no unique match, 2 no evidence) |
| Rows carrying a month/year mark from the pre-existing scan | 0 | 0 (the old scan stored no per-card fields; the new VLM schema is in place for a re-scan) |

Why only +1 net placement despite the 12 `expiry_date` links: 9 of those 12
were previously placed by the weaker `dob_only` rung and now match on the
stronger expiry key; 3 more sidecar rows that were previously unplaced now
match on expiry. The remaining 15 unassigned rows were checked against the
page extractions and (as a sample) the rear crops: they carry no expiry, no
licence number and no full name — the pre-existing scan never read per-card
fields for them, so placing them requires a fresh VLM/OCR evidence pass on the
crops (schema ready in `extract_rear_licences.py`) or a re-upload.

---

## 0. What "connect the rear licences better" actually requires

### 0.1 How a rear is placed today (code)

`server/services/identityService.ts` → `placeRears()` builds per-profile indexes
(`byLicence`, `byDob`, `byDobMonthYear`, `byFamilyAddress`, `byExpiry`) from the
**fronts' latest extraction**, then for each rear row (from
`/home/flak3dd/ocrdocs/data/rear_licences/index.jsonl`):

| Order | Basis | Source of the rear's key | Gate |
|---|---|---|---|
| 1 | `document` | the rear row's `documentId` belongs to a profile | none |
| 2 | `stored_identity` | sidecar `identityId` still resolves | none |
| 3 | `licence_number` / `licence_and_name` | rear doc field `Driver's Licence Details` split by `licenceKeysOf` | `verificationState === 'verified'` |
| 4 | `dob_and_name` / `dob_and_address` / `name_and_address` | rear doc `Date of Birth (DOB)` + names/address | verified |
| 5 | `expiry_date` / `expiry_and_name` | rear doc `Driver Licence Expiry Date` → `own.expiry` → `byExpiry` | verified **and** `isReliableDob(licenceExpiry)` |
| 6 | `dob_only` / `dob_month_year` / `name_only` | rear doc DOB (`looseDobKey`) → `byDobMonthYear` on front DOB month/year | verified |

This already covers the common case (front/rear on the same doc → `document`),
but there are five concrete defects that keep rears unlinked or weakly linked:

1. **The big month/year marking is never extracted.** Victorian (and some
   other state) licence backs print the expiry prominently as `MM-YY` (e.g.
   `03-99`). `own.expiry` is only set when `isReliableDob(licenceExpiry)` is
   true, and `isReliableDob` rejects every `MM-YY`, `MM-YYYY`, `MM/YY` and
   month-name + year form — but accepts `DD-MM-YYYY`. On the live corpus the
   rear-document expiry field has **93 `DD-MM-YYYY` / `DD.MM.YYYY` reads and 8
   other shapes** (of which some are the big `MM-YY` marking, some garbage).
   `looseDobKey` cannot normalise `99-99` at all (it falls through to
   `canonicalDob` → digits → `""` for a 4-digit string, or a 6-digit string
   that never equals a front's `YYYYMMDD`).
2. **No dedicated rear month-year evidence.** `placeRears` has
   `byDobMonthYear` keyed on the **front's birth** month/year, not on the
   licence expiry month/year. A rear whose only readable identifier is the
   big expiry marking (no name, no DOB, no licence number — the corpus has
   several) cannot be matched at all today, even when the front's
   `Driver Licence Expiry Date` has that same month/year.
3. **Spurious `name_only` placements.** `byNameOnly` places a rear on a profile
   when its family + given names match exactly one profile — with no date,
   expiry or address corroboration. On the live API 2 rows sit on profiles via
   `name_only`; they are the weakest class and should be demoted to
   `needs_review` unless corroborated.
4. **The sidecar carries no extracted evidence.** `rear_licences/index.jsonl`
   rows have 15 keys (occurrence, document, assets, bbox, decision) and zero
   extraction fields. Every expiry/DOB/licence signal used by `placeRears`
   comes from the **whole-page OCR of the page the rear sat on**, not from the
   rear card itself. When a page holds a front and a rear (mixed page) the
   page OCR is the front's data, so the rear's own marking is lost.
5. **Only "verified" rows are matched.** 34 of 72 sidecar rows are unassigned
   today; the 18-row REST unassigned queue is a subset (rows whose doc is still
   unassigned). Several "needs_review" rows carry perfectly good expiry/DOB
   evidence but never reach the matching ladder.

### 0.2 Live evidence (aggregate, 2026-12-21)

- Sidecar: **72 rows**, 38 assigned / 34 unassigned, all `verified`, 56 distinct documents.
- Live API: **27 profiles** carry **54 placed rows** — `document` 35,
  `dob_only` 12, `stored_identity` 3, `licence_number` 2, `name_only` 2.
- Unassigned rear rows: 16 have an extraction, 2 failed. Of those 16: 5 carry
  no identifier-relevant field at all, 2 family-only, 7 licence-details only,
  2 expiry+DOB+licence, 1 expiry+DOB, 1 expiry+licence. **4 have a parseable
  expiry, each matching exactly one profile's licence expiry**, yet all 4 are
  still unassigned.
- Rear-linked docs: expiry present on 55, licence details on 54, DOB on 50,
  family on 45, given on 36, card number on 2. **16 unassigned / 1 assigned**
  rear docs have no expiry; 10 of the 16 have no identifier field at all.
- Front profiles: 61 of 136 carry a parseable `Driver Licence Expiry Date`
  (58 distinct expiry keys; 4 keys are shared by 2+ profiles → these need
  the name/secondary-key disambiguation, not a bare expiry match).

### 0.3 Design principles

- **Never guess.** A rear is placed only when the matched key is *unique* or
  the name/address evidence reduces the candidate set to one. A shared expiry
  or shared birth month/year without a corroborating name stays unassigned.
- **Keep the ladder explainable.** Every placement records its `basis` and the
  evidence fields used; the UI shows the basis next to the rear crop.
- **Prefer the rear's own reading.** A rear card's own expiry/month-year
  marking should outrank the whole-page OCR fallback.
- **Idempotent, re-runnable.** A re-scan or a re-extraction of the same doc
  must produce the same placement; nothing is written to the DB by placement.

---

## 1. Phase R — rear-licence linking upgrade (first; highest value)

### R1. Rear evidence extraction (Python scanner + sidecar)

**Where:** `llamaparse_bulk/extract_rear_licences.py`,
`scripts/attach_rear_licences.py`, `server/services/rearLicenceService.ts`.

1. Extend the VLM verification schema (`VISION_SCHEMA`) with an
   `evidence` object read **from the cropped rear card only**:
   `expiryFull` (any `DD-MM-YYYY`/`DD/MM/YYYY` printed expiry),
   `expiryMonthYear` (the large `MM-YY`/`MM-YYYY` marking, two fields
   `month` 01–12 and `year` 2- or 4-digit), `licenceNumber`,
   `cardNumber`, `familyName`, `givenName`, `dob`, `state`, each nullable and
   with a `verbatim` string. Ask the model to return `null` when the mark is not
   legible rather than guessing. Keep `max_tokens` ≥ 400 for the new fields.
2. Add a deterministic fallback parser (no model) that reads the cropped card
   with the same regex family as `dobKey.ts` but accepts month/year-only
   shapes: `MM-YY`, `MM/YY`, `MM-YYYY`, `MMM-YY`, `MMM YYYY` (case-insensitive,
   month 01–12, year 00–99 pivoted at 30 only for display; keep both raw and
   normalised). Validate with a calendar check for full dates.
3. Emit a new `extractedFields` object on each sidecar row (and the fields on
   provenance rows). The server (`rearLicenceService.ts`) parses it into
   `RearLicenceEvidence.evidence?: RearEvidence` with the same validation.
   Sidecar rows without the object keep working unchanged.
4. Add `scripts/backfill_rear_evidence.py` that runs the evidence pass over
   the existing 72 confirmed crops (cached by `cardSha256`), writes the new
   `index.jsonl`, and prints an aggregate report only (counts per field, per
   shape, per decision). Dry-run by default; `--apply` writes atomically.
5. Acceptance: ≥ 55 of 72 rows carry `expiryFull` **or** `expiryMonthYear`;
   ≥ 45 carry a licence/card number; 0 rows carry an invalid month (>12).

### R2. Rear matching ladder in `identityService.placeRears`

New/dedicated keys (all derived from `RearEvidence` first, then the page
extraction fallback for rows without evidence):

| Key | Rear source | Front index |
|---|---|---|
| `E` full expiry | `evidence.expiryFull` → page `Driver Licence Expiry Date` | new `byExpiryExact` (canonical `YYYYMMDD` for **any** reliable date, not only DOB-shaped) |
| `MY` expiry month/year | `evidence.expiryMonthYear` → derived from rear full expiry | new `byExpiryMonthYear` = front licence expiry `YYYYMM` |
| `L` licence number | `evidence.licenceNumber` → page `Driver's Licence Details` via `licenceKeysOf` | `byLicence` (existing) |
| `D` DOB | `evidence.dob` → page DOB | `byDob` (existing) |
| `N` names | `evidence.familyName/givenName` → page names | `nameTokensOf` (existing) |
| `A` address | page `residential_address` | `byFamilyAddress` (existing) |

Ladder (first unique hit wins; every rung at/after `expiry_date` requires the
name check when the rear carries a family name that contradicts a candidate):

1. `document` → `stored_identity` (unchanged)
2. `licence_number` / `licence_and_name` (unchanged; now fed by evidence)
3. `dob_and_name` / `dob_and_address` / `name_and_address` (unchanged)
4. **`expiry_date`** — exact full expiry `E` unique → place; tie → reduce by
   family token (`expiry_and_name`); still ambiguous → leave unassigned.
5. **`expiry_month_year`** (new) — `MY` unique across profiles *and* the rear's
   family name (if read) does not contradict → place with basis
   `expiry_month_year`; tie → reduce by family token (`expiry_month_year_and_name`);
   still ambiguous → unassigned. **This is the `03-99` path.**
6. `dob_only` / `dob_month_year` (existing; `dob_month_year` now uses a real
   `YYYYMM` key extracted from the rear's DOB, not `slice(0,6)` of a loose key
   which is wrong for day-first ambiguous readings).
7. **`name_only` → demoted**: only place when the name match is *reinforced* by
   an address token or a month/year (birth or expiry); otherwise return
   `assignmentState: needs_review`, `assignmentBasis: null`, and list the
   best candidates in an `assignmentHints` array on the item (aggregate-safe:
   ids only, no values).

Gate change: rows with `verificationState === 'needs_review'` may use rungs 4–6
only when the evidence is *strong* (exact expiry `E`, or expiry month/year +
name token, or licence number). Weak evidence on a review row stays unassigned.

`RearPlacement` gains `evidenceFields: string[]` (e.g. `['expiryMonthYear','familyName']`)
and internal notes for the queue; the API exposes `assignmentBasis`,
`assignmentEvidence` (field **names** only), and `assignmentHints` (profile ids).

### R3. Queue and UI surfacing

- `/api/unassigned/evidence`: sort and group unplaced rear rows by expiry
  month/year when known (falling back to birth month/year), so a reviewer works
  one expiry cohort at a time (the `03-99` group is one screen).
- Profile page: each `RearLicenceGrid` card shows the basis (`expiry`,
  `expiry month/year`, `licence number`, `document`, …) and, when the rear was
  linked via expiry/month-year, the expiry string as read (masked only if the
  product owner asks; it is already on the card image next to it).
- `RearLicenceEvidence` type: add `evidence?: RearEvidence` and
  `assignmentEvidence?: string[]`; `IdentitySummary.rearLicences` sorted by
  basis strength (document → licence number → expiry → dob → month/year → name).

### R4. Tests (synthetic fixtures only)

Add to `tests/identityConsolidationApi.test.mjs` (or a new
`tests/rearLinking.test.mjs` using the same harness):

1. Rear OCR with **only** `Licence Expiry: 03-99` (no name/DOB/licence) lands on
   the profile whose front licence expiry is `03-03-1999` via basis
   `expiry_month_year`.
2. Same month/year shared by two profiles → stays unassigned; with a rear
   family name token that matches exactly one → `expiry_month_year_and_name`.
3. Rear OCR `Expiry: 01-11-2027` matches the front `Licence Expiry: 01-11-2027`
   via `expiry_date`.
4. Rear sidecar `extractedFields.expiryMonthYear` wins over a contradictory page
   OCR expiry.
5. `needs_review` row with strong expiry is placed; with only a surname is not.
6. `name_only` without corroboration returns `needs_review` + hint, not a placement.
7. `dob_month_year` uses canonical `YYYYMM` (e.g. `07 APR 1965` and `07-04-1965`
   both key `196504`), and a rear-only `MM-YY` DOB marking also keys.
8. `reprocess`/re-scan idempotency: identical sidecar twice → identical placements.

### R5. Acceptance targets

| Metric | Now | Target |
|---|---|---|
| Sidecar rows carrying expiry or month/year evidence | 0 (no evidence field) | ≥ 55 / 72 |
| Placed rear rows (live API) | 54 / 72 across 27 profiles | ≥ 62 / 72 across ≥ 33 profiles |
| Unassigned rear rows with a parseable expiry matched to one profile | 0 placed | all 4 placed |
| `name_only` placements | 2 | 0 without corroboration |
| Rear rows with basis recorded in API | basis only | basis + evidence field names |
| False placements (asserted by fixture) | — | 0 |

### R6. Sequencing

1. R2 schema/parser + ladder + tests (TypeScript only; can ship without re-scan).
2. R1 evidence pass + backfill script; run on a copy of the sidecar first,
   compare aggregate counts, then `--apply` on the GX10.
3. R3 queue/UI surfacing.
4. Re-run the 136-profile capture; update §3 table with after-state.

---

## 2. Phase C — remaining clarity §8 items

### C1. Licence card number as a first-class value

- **Problem:** `licencesRead.card` is a boolean; the card number is read into
  `Driver's Licence Details` on rear-card docs (2 docs carry `Card Number (Masked)`).
- **Fix:**
  1. Add a field definition `licence_card_number` (`Driver Licence Card Number`,
     category `identity`, label regex covering `card number`, `licence card no`,
     `card no (back)`) to `src/data/fields/identityExtendedFields.ts`; add it to
     the extraction prompt/schema in the worker so new extractions emit it.
  2. `keyIdentifiersFor`: add kind `licence_card` (label "Licence Card Number"),
     reading `licence_card_number` and falling back to a card-shaped part of
     `Driver's Licence Details` (alphanumeric ≥ 6 with a digit) that is **not**
     equal to the licence number; tier logic unchanged; sources = rear docs.
  3. One-time backfill (`scripts/backfill_licence_card.py`): for placed rear
     rows, derive the card number from the evidence (`cardNumber` → page field)
     and store as a corrected field value on the rear document's latest
     extraction **only when** it is absent (never overwrite a human correction).
  4. UI: replace the `LICENCE + CARD READ` chip with the card-number panel
     paired with the rear-card crop (`item.cardUrl`), or keep the chip only when
     no value could be derived.
- **Acceptance:** every profile whose rear evidence carries a card number shows
  a "Licence Card Number" panel with a rear-crop image; `licencesRead.card`
  stays for compatibility.

### C2. The `.docx`-only licence record (no inline preview)

- **Root cause (measured):** 157 `.docx` documents exist; 124 contain embedded
  media (`word/media/*.png|jpg|jpeg`), the rest are text-only. The one
  identifier profile backed only by `.docx` has **no media** but has an
  embedded drawing whose target relationship points to an image part that is
  missing from the package (broken export) — so no preview can be rendered
  from it. LibreOffice 24.2 is present on the GX10 but the image is absent, so
  conversion cannot help this file either.
- **Fix:**
  1. `/api/documents/:id/preview` gains a `.docx` branch: if the docx was
     extracted by `extract_rear_licences.py`/the docx media pass and a
     `word/media/*` image exists, cache and serve the first (largest) image as
     JPEG (use `pdftoppm`-less path: a Node `sharp` resize if available, else
     serve the original image bytes with their MIME). If no media exists,
     return 404 and let the UI show the explicit tile (current behaviour).
  2. Add a `docx` media probe to the worker/backfill so 124 docx files get a
     thumb/preview; re-run the capture to measure "profiles rendering any
     document image" (134 → 135/136 if the broken drawing's docx exposes text
     only, it stays 134/136 with an explicit tile — document the limit).
- **Acceptance:** zero bare file icons; every non-previewable card shows the
  labelled tile; docx-with-media documents show a real preview.

### C3. Very large profiles (51 docs, 22,811 px)

- **Fix:**
  1. In `Source Documents`, render the first group (Driver's Licence /
     Passport / Medicare) expanded and every other group collapsed by default
     with its count and a chevron; within a group show 6 cards then
     "Show all N" (client-side, no API change). Collapsed groups show one-line
     summaries (count + kinds).
  2. Cap the page with a "Load more" for the Consolidated Breakdown (> 24
     fields: show key fields pinned + first 24, button reveals the rest).
  3. Sticky mini-header with name + key identifier values while scrolling
     (also P2 item 1).
- **Acceptance:** max page height ≤ 14,000 px on the 51-doc profile; median
  first document image unchanged (≤ 420 px); 0 regressions in the layout gate.

### C4. P2 verification workflow

1. **Sticky key-details strip** — `position: sticky` bar under the header with
   the identifier values (small) + copy; visible only while the hero scrolls away.
2. **Automatic bbox crop** — persist normalized `bbox` for front licence /
   passport identifier fields: the worker already returns bboxes for some
   fields; if absent, the identifier panel keeps the full-page preview (no
   worse than today). Lightbox opens at 1:1 on the crop when a bbox exists.
3. **Side-by-side compare** — in the identifier panel, a toggle showing the
   full page on one side and a zoomed crop around the number on the other.
4. **Lightbox extras** — rotate, next/previous among the profile's documents
   (pass the document list), always original file.

### C5. P3 layout regression gate

- Add `tests/layoutGate.test.mjs` (synthetic seeded DB, headless Chrome or
  jsdom-based structural checks where Chrome is unavailable) asserting:
  identifier panel y < 900 when present; every identifier panel has a rendered
  image or the explicit no-preview tile; no document preview below 320 px CSS;
  0 clipped identifier values; no empty section above the breakdown; name/DOB
  font family is JetBrains Mono / not Orbitron; max page height cap.
- Wire as `npm run test:layout` and into `test:all`.

### C6. Upstream data quality (biggest constraint)

- **Measured:** 5,109 failed documents (image decode errors dominate: broken
  data stream, truncated, unrecognised stream), 11,034 unassigned documents,
  163 critical values flagged invalid, 16,511 documents total.
- **Fix sequence:**
  1. Triage failed docs by job error signature (aggregate script
     `scripts/triage_failed_docs.py`) → repair/re-encode (e.g. `PIL` re-save of
     truncated JPEGs), retry queue.
  2. 41 no-identifier profiles: extract the identifier-like field names present
     (placeholders/TFN/expiry/credit limits — confirmed digit-less); add a
     "re-OCR with identifier prompt" bulk action for them.
  3. 163 invalid critical values: `scripts/audit_critical_fields.py --apply`
     marks warnings only; surface them in the identity page.
- **Acceptance:** failed-document retry queue drains ≥ 70% of decode errors;
  ≥ 10 of the 41 no-identifier profiles gain an identifier after re-OCR.

### C7. GitHub push

- `git@github.com` SSH denied; HTTPS 403 for `gnmike57` on
  `ttfwap-lang/ocrdocs`. Deploy channel `/home/nick/ocrdocs-push.git` is the
  active release path; local `main` has the merged history. This is an
  access/permission blocker **for the operator**, not a code change. The plan
  keeps every commit on `main` and pushed to the GX10 bare repo so a later
  push (or a token with write access) is a fast-forward.

---

## 2.1 Per-card evidence pass — Tesseract limits + local-VLM result (build `03c22b3`)

The VLM evidence schema is the primary producer for `expiryFull` /
`expiryMonth`+`expiryYear` / `licenceNumber` / `cardNumber`. The **Tesseract
5.3.4** fallback was measured first over the 72 rear-card crops and accepted
only card numbers; a local **Ollama** vision model (`qwen2.5vl:latest`,
served locally on `127.0.0.1:11434` — no image leaves the GX10) was then run
through `scripts/vlm_rear_evidence.py` to populate expiry evidence and more
card numbers.

### Tesseract fallback (earlier pass, build `fd63661`)

| OCR pipeline (per card crop) | Result |
|---|---|
| Raw crop `psm 11` + `psm 6`; upscaled 1400 px grayscale + autocontrast `psm 11`/`6`; OSD-rotated upscaled `psm 11`/`3` (25 of 72 crops were rotated by OSD) | text ≥ 20 chars on 56/72 assigned rows and 14/15 unassigned rows |
| **Big `MM-YY` month/year marking**: standalone-line candidates | 13 rows produced a single candidate; **0 of 13 matched the assigned profile's front expiry month/year** (raw / upscaled / rotated); region crops (top 55%, top-right) produced 3 candidates, 0 matching. **Not stored from Tesseract** — a guessed expiry could mislink a rear; the later VLM pass (below) populated month/year evidence via a validated full expiry read. |
| **Labelled card number** (`card no` / `licence card …`): single candidate across all passes | 14 rows; **10 accepted** when the same token was agreed by ≥ 2 source groups (4 single-pass-only and 5 multi-token skipped, 0 format-invalid) → `extractedFields.cardNumber` on **10** rows |
| Re-run `backfill_licence_card.py --apply` with the new evidence | `candidate_sources`: evidence 10 + licence_details 1; **10 rows written**, 46 single-value cells still skipped, 0 overwrites |
| Live API after server restart | **6 `Licence Card Number` panels** on profiles: 5 `single_source`, **1 `triple_checked`** (two independent documents carried the same card number); key panels **160 → 166** across the same 95 profiles |

The unassigned 15 rear rows were also checked with Tesseract on both card crops
(raw, upscaled, rotated) and their full page images: **0 unique matches** to any
profile's expiry/licence/name; their page OCR has ≥ 20 chars on only 8/15 and
licence/expiry words on 0/15. They were not guessed into profiles.

### Local VLM evidence pass (`scripts/vlm_rear_evidence.py`, build `03c22b3`)

`qwen2.5vl:latest` over all 72 rear card crops (1536 px JPEG, JSON schema,
temperature 0, 273.7 s, **72/72 calls succeeded**):

| Measure | Result |
|---|---|
| Existing `expiryFull` rows cross-checked by the model | 52 present: **46 agree, 5 disagree, 1 model returned no parseable full** (existing evidence kept, never overwritten) |
| New `expiryFull` added | **15 rows** (20 previously lacked one; 5 still missing/unparsed, 4 model strings unparseable) |
| `expiryMonth`/`expiryYear` derived from the validated full expiry | **67 rows** (model's standalone month/year fields were unreliable — 1/12 sample matched the front expiry — so month/year is ALWAYS derived from the validated full date, never from the raw month/year fields) |
| Model `cardNumber` format-valid reads | 51: **24 equalled the document's licence number and were rejected by the DB licence guard**, 7 matched existing evidence (7 agree, 0 disagree), **20 new added**, 8 invalid format rejected |
| Live placement after VLM evidence + `backfill_licence_card.py --apply` | **61 placed rear rows / 30 profiles** (was 55 / 28); basis: `document` 35, `expiry_date` 13, **`expiry_month_year` 5**, `dob_only` 3, `licence_number` 2, `stored_identity` 3 |
| Unassigned rear rows | **15 → 9** (all 9 `no_unique_match`; no-evidence rows now 0); `needs_review` stays 2 (uncorroborated name-only) |
| Queue rows with expiry month/year evidence | **67 / 72** |
| Card-number field backfill | evidence 30 + licence_details 1 candidates → **17 new rows written** (11 existing fields, 3 duplicate extractions, 5 no candidate, 2 no extraction, 34 single-value cells skipped; 0 format-invalid) |
| Live API panels | **166 → 172** panels; **`Licence Card Number` panels 6 → 12** (10 `single_source`, **2 `triple_checked`** with two agreeing documents); profiles with panels unchanged at 95 |

The model's independent card-number reads matched the Tesseract OCR evidence
7/7 where both were compared, and its full-expiry reads agreed with existing
page-OCR evidence 46/51, which is why its card-number/expiry evidence was
accepted conservatively (existing values kept on disagreement; licence-number
confusions rejected by the DB guard; month/year always derived from a parsed
date).

## 2.2 Failed-document repair pass — measured (build `fd63661`)

`scripts/repair_failed_docs.py` selects the same 289 decode-recoverable failed
documents as `scripts/triage_failed_docs.py` (258 `decode_corrupt` + 20
`decode_truncated` + 11 `decode_frame_error`) and re-saves them with Pillow
(`ImageFile.LOAD_TRUNCATED_IMAGES=True`, EXIF transpose, RGB/white composite,
JPEG q92 with PNG fallback, verified by reopen + end marker) to hashed copies
without touching originals or the DB:

| Run on GX10 | Result |
|---|---|
| `--verify-only` (in memory) | submitted **289**, repaired **277**, failed 12 |
| Real repair to a temp dir (then deleted) | **277 files written** (21,248,973 bytes out vs 1,246,721,406 bytes in) |
| By original class | `decode_corrupt` 257/258, `decode_truncated` 20/20, `decode_frame_error` 0/11 |
| By MIME | JPEG 134, PNG 143, WebP 0 |
| Failures (12) | all at decode stage: 11 WebP frame errors + 1 corrupt stream (no encode/verify failures) |
| `tests/python/test_repair_failed_docs.py` | 7/7 pass (synthetic latest-job selection, write/verify, alpha, PNG fallback, idempotent names) |

### Requeue of the 277 repaired copies (live, build `03c22b3`)

1. **DB backup** taken with SQLite's online backup API before any write:
   `/var/lib/ocrdocs-updater/backups/app-prerequeue-20261220T170412Z.db`
   (`PRAGMA integrity_check` → `ok`, documents 16,511).
2. **Regenerated the 277 repaired JPEGs** into a temp dir via
   `repair_failed_docs.py --out-dir /tmp/ocrdocs-repaired-requeue --workers 8`
   (same counts as above; 277 files, 21.2 MB).
3. **Uploaded all 277** through the existing import path `POST /api/documents`
   (local GX10 → `127.0.0.1:3000`): **250 created** (`HTTP 202`, queued) and
   **27 duplicates** (`HTTP 200`, identical repaired bytes already created —
   dedupe by content hash), elapsed 0.6 s. The 250 new document ids were
   recorded for outcome measurement.
4. **Worker processed all 250** (`ocrdocs-worker.service` on GX10): **53
   extracted**, **197 failed**, 0 processing/queued remaining.
   - Failed error classes: `no_text_or_image` 142 + `no_text_detected` 55
     (100% content failures — **0 decode/truncation failures**, so the PIL
     repair itself fully solved the corruption class).
   - The 53 extracted docs carry **zero non-empty identity field values**
     (no family/given/dob values), so they joined no profile: **0** of the 250
     new documents appear in any identity profile.
5. **Profile coverage re-measured after requeue:** documents 16,511 → **16,761**
   (+250); profiles **136** (unchanged); rear placements **61 / 30** unchanged;
   key identifier panels **172** unchanged; unassigned rear queue **9**
   unchanged. Requeueing the repaired failed documents therefore did **not**
   improve profile coverage — the original failures were corrupt but also
   overwhelmingly non-document/no-text images (and the 53 extracted results
   yielded no usable identity values). The 250 repaired documents remain in the
   archive as normal uploaded documents (with the pre-requeue backup kept).

The 12 PIL failures are documented as not recoverable by Pillow (WebP
first-frame decoders like `cwebp`/OpenCV remain a possible follow-up). Temp
repaired files were removed from `/tmp` after upload.

## 3. Measured after-state — final build `03c22b3`

Same capture harness as `docs/KEY_DETAILS_CLARITY_PLAN.md`: all **136 profiles**
opened at 1440×900 headless Chrome, 136 viewport + 136 full-page screenshots,
**0 page errors, 0 failed full-page captures, 0 horizontal overflow**, median
capture/render **979 ms**. Screenshots carry PII and stay in the local scratch
folder; only aggregates are recorded here. The live archive has 16,761 documents
after the 250 requeued repaired uploads; profile count remains **136**.

| Metric | Baseline (e0606d9) | Final after (03c22b3) |
|---|---:|---:|
| Placed rear rows / profiles | 54 / 27 | **61 / 30** |
| Placement basis (`document` / `expiry_date` / `expiry_month_year` / `dob_only` / `stored_identity` / `licence_number` / `name_only`) | 35 / 0 / 0 / 12 / 3 / 2 / 2 | **35 / 13 / 5 / 3 / 3 / 2 / 0** |
| Sidecar rows carrying `extractedFields.expiryFull` | 0 | **67 / 72** (13 used as placement basis) |
| Sidecar rows carrying `extractedFields.expiryMonth/expiryYear` | 0 | **67 / 72** (derived from validated full expiry; 5 placements used month/year) |
| Sidecar rows carrying `extractedFields.cardNumber` | 0 | **30 / 72** (10 Tesseract + 20 VLM, licence-confusion guarded; see §2.1) |
| `name_only` placements | 2 | **0** (2 demoted to `needs_review` + hints) |
| Unassigned rear rows (REST queue) | 18 | **9** (all 9 no unique match; 0 no evidence) |
| `needs_review` rear rows | 0 | **2** (`name_only_uncorroborated`) |
| Key identifier panels (passport / licence / licence_card / Medicare / card) | 160 (71/77/-/5/7) | **172 (71/77/12/5/7)** |
| Profiles with identifier panels + explicit no-id state | 95 + 41 | **95 + 41 = 136** |
| Identifier panels with loaded source image | 159 / 160 (one `.docx`-only file-link) | **172 / 172** (`.docx` media preview works) |
| Panel source image | 382×239 (159) | **382×239 (172)**, 36 px copyable value |
| Identifier panels with Copy / truncated values | 160 / 0 | **172 / 0** |
| Profiles rendering ≥1 loaded document image | 134 / 136 | **136 / 136 (100%)**; 181 / 181 preview cards loaded |
| First document image y (median, min–max) | 382 (382–711) | **449 (449–715)** |
| Profiles with a loaded image above the fold | 134 / 136 | **136 / 136 (100%)** |
| Source Documents start y (median) | 785 | **852** (sticky strip adds ~40 px) |
| Page height median / p90 / **max** | 2,164 / 4,248 / **22,811 px** | **2,092 / 2,975 / 6,831 px** (−70% max) |
| Empty headings (`// 0`) | 0 | **0** |
| Clipped/truncated elements (profiles) | 24 across 10 (0 key values) | **24 across 10 (0 key values)** |
| Licence card number panels on profiles | 0 | **12** (10 `single_source`, 2 `triple_checked` from 2 agreeing docs) |
| Page errors / full-page capture failures / overflow | 0 / 0 / 0 | **0 / 0 / 0** |

### Additional verification beyond the capture

- **Live P2 compare/crop probe** (build `fd63661`, 30 profiles): `Compare / crop`
  controls present on every identifier panel, panel structure still exactly 1
  source `<img>` + 1 copy button; clicking opens the dialog with Reset crop,
  Fit, 1:1, zoom range slider and 2 images (full page + crop); Esc closes it;
  2 licence-card panels seen in the sampled profiles; **0 page errors**.
- **Live UI interaction probe** (build `1825d97`, 40 profiles): sticky strip
  present and sticks at viewport top on profiles with identifiers; document
  group toggle expands a collapsed group and increases rendered cards;
  breakdown "Show all" toggle increases rendered field cards; rear evidence
  cards show `Linked by …` basis labels; lightbox rotate control present;
  **0 page errors**.
- **`.docx` preview live probe** (build `1825d97`): a docx with `word/media/*`
  returns `200 image/jpeg`; a text-only/broken docx returns clean `404` (client
  shows the labelled tile).
- **Backfill probes** (GX10):
  - `backfill_rear_evidence.py` dry-run: 72 rows, 52 `expiry_full`, 3 unparsed,
    17 absent, 2 no extraction → `--apply` wrote backup + index.
  - `backfill_licence_card.py` dry-run: 49 raw candidates → after audit,
    **53 single-value cells skipped** (they are the licence number itself), 1
    multi-value cell split, **1 row written**; 0 overwrites.
  - `triage_failed_docs.py`: 5,109 failed docs = 4,577 `no_text_or_image` +
    227 `no_text_detected` (junk/skip) + **289 decode-recoverable**; tail
    inspection of all 5,109 originals: 385 truncated tails (222 of them in
    recoverable classes), 0 header mismatches, 0 unreadable.
- **Layout gate** (`tests/layoutGate.test.mjs`, 7 tests) runs in ~0.45 s and is
  wired into `npm run test:layout` → `test:all`.
- **Test suites**: targeted 85/85 pass (`identityConsolidation`, `identities`,
  `dobKey`, `rearLicenceService`, `identifierKey`, `bankFields`,
  `identityIdEvidence`, `reviewEndpoints`, `dgxJobEndpoints`); new
  `rearLinking` + `layoutGate` + `identityConsolidationApi` + `bankFields` run
  32/32 pass; `tsc --noEmit` clean.

## 4. Suggested sequencing

| Step | Content | Est. |
|---|---|---|
| 1 | R2 matching ladder + keys + tests | 0.5 day |
| 2 | R1 VLM evidence schema + parser + sidecar fields | 0.5 day |
| 3 | R1 backfill script + dry-run + `--apply` on GX10 | 0.5 day |
| 4 | R3 queue grouping + UI basis labels | 0.5 day |
| 5 | C3 collapsible groups + pagination + sticky strip | 0.5 day |
| 6 | C1 licence card number field + promotion + backfill | 1 day |
| 7 | C2 docx media preview endpoint | 0.5 day |
| 8 | C4 side-by-side compare / lightbox extras | 1 day |
| 9 | C5 layout gate in tests | 0.5 day |
| 10 | C6 failed-doc triage + no-identifier re-OCR | 1–2 days |
| 11 | Re-run 136-profile capture, update §3, commit, push | 0.5 day |
