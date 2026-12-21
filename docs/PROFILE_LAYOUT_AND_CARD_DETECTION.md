# Profile tiers, current address/employment, and rear card-number detection

Date: 2026-12-21

## Profile layout (identity detail page)

The identity detail page now uses three explicit tiers and keeps every existing
clone/copy/review control working (`tests/layoutGate.test.mjs` pins the DOM):

**Tier 1 — primary identity**
- Name (plain legible mono; never the Orbitron display face).
- Work sub-heading directly under the name: **job title · company** (when
  either is available) with the employment status available in Tier 2.
- Date of Birth, Credit Score, and **Current Address** as peer fact cards. The
  address card spans two columns where space allows and links back to its
  source document.
- Key identifier panels: passport, driver licence, **licence card number**,
  Medicare and card number, each with its source preview and copy button. The
  licence-card panel prefers the rear-licence card crop as its preview (no
  side-by-side Compare button for a direct crop).
- The sticky strip also carries the current address next to the key IDs.

**Tier 2 — work & secondary context**
- Job title / occupation and company / employer (highlighted, with a
  `deciphered from document text` marker when read from raw text).
- Employment status/type, employment tenure, email, mobile, ABN, driver
  licence expiry, driver licence state/territory, preferred contact method.
- Values that fail basic shape checks (malformed email, non-11-digit ABN,
  obvious fragments) are not promoted into Tier 2.

**Tier 3 — remaining details**
- Everything not promoted to Tier 1 or Tier 2, in catalogue order, with the
  existing first-24 + `Show all N fields` toggle. Address block fields are
  promoted/hidden when the Current Address card uses them; a postal address is
  only hidden when it is the fallback shown as the Current Address.

## Server-side summaries

`server/services/identityService.ts` computes two new `IdentityDetail` fields:

- `currentAddress`: best plausible `Residential Address` across all of the
  person's documents (approved, then confidence), else an address composed
  from the structured components of **one** document (requires a street name;
  unit/street number/postcode may be numeric), else a street-like postal
  address. Junk values (bare postcode, timestamp header, OCR fragment, URL,
  single word) are rejected instead of promoted.
- `employment`: best plausible `Occupation / Industry`, `Employer / Company
  Name` and `Employment Status / Type` across all documents (leading labels
  like `Name:` stripped, boilerplate fragments and sentence-like values
  rejected), then strictly-labelled raw-text lines as a fallback (`Occupation:`,
  `Employer:`, `Company Name:`, `works at`, `employed by`, ...). A role written
  as `Role at Company` is split when no separate employer exists. Returns null
  honestly when nothing usable exists.

The rear-licence evidence `cardNumber` is merged into `keyIdentifiers` as kind
`licence_card` (format-checked, rejected if it equals the licence number) with
the rear card crop as the preferred source preview. The rear grid also prints
`Card No.` under each crop. `licencesRead.card` now reflects a format-valid
rear-evidence card number (or card-number field), so the `LICENCE + CARD READ`
badge appears on profiles where the card number was actually read.

## Rear card-number detection (top-right of rear cards)

Two scripts in `scripts/` address the top-right `CARD NO.` block (especially
Victorian rear cards) that full-card OCR/OSD previously missed:

- `ocr_rear_crop_evidence.py` (Tesseract path): scores all four rotations when
  OSD returns no angle, normalises `CARDN0` -> `CARD NO`, and adds an upscaled
  **top-right** crop pass (psm 6 + 11) alongside the full-card passes. The
  conservative union/support/format rules are unchanged.
- `rear_card_vision.py` (OpenAI-compatible vision path): auto-orients the card,
  builds a grayscale/autocontrast full-card view plus a 2× zoomed top-right
  crop, asks the vision model for the card number (full+top-right, then a
  second independent pass with crop-first + alternate prompt), requires both
  passes to agree on the same format-valid number, rejects date shapes and
  any number equal to the holder's licence number, and only fills missing
  `extractedFields.cardNumber` values in the sidecar unless
  `--overwrite-verified` is explicitly passed. Dry-run is the default;
  `--apply` backs up `index.jsonl` with a timestamp and replaces it
  atomically. Prints aggregate counts only.

On the operator's hub, only answers whose returned model starts with
`deepseek-ai/` were accepted (`--accept-model-prefix deepseek-ai/`); the
`deepfrost`, `NOCREDIT` and `SMART:GLM>FLASH>V2L` aliases were cycled until one
returned the DeepSeek vision model, because the fallback non-DeepSeek replies
dropped the images.

Measured on the 65 live rear crops (2026-12-21):

| stage | rears with `cardNumber` |
|---|---:|
| before | 26 / 65 |
| after two-pass verified apply | 41 / 65 |

Of the 65 rows: 13 existing values were confirmed by the independent vision
pass, 15 missing values were added only after two agreeing passes, 5 existing
values were corrected after two agreeing passes (backed up and audited), 7
existing values were kept because the vision pass found no valid card number,
24 missing rows stayed empty (18 no valid/format-invalid read, 5 passes
disagreed, 1 crop not a single card) and one existing conflict was left
untouched. The sidecar index was backed up on GX10 before replacement. After
deployment, 38 of the 61 assigned rear rows carry `evidence.cardNumber`, and
24 profiles show a Tier 1 licence-card panel (up from 11 profiles that had a
card-number field only).

## Broker-detail purge extension (profile audit)

`scripts/purge_broker_details.py` now also:

- clears leftover **broker home-address components** (street number 2,
  Warrandyte/OCR variants, postcodes 3113/3122, VIC) on an extraction that
  also carries a purged broker address row — previously the full address was
  cleared but its components survived and could be re-composed as someone
  else's current address;
- treats HTML table fragments (`</td>`, `</b>`, ...), malformed email values
  and `Residency / Citizenship Status` footer fragments as page fragments;
- retains the existing broker fingerprint/protection rules, dry-run default
  and mandatory backup for `--apply`.

Applied to the live DB (2026-12-21, server/worker stopped briefly, backup
`data/backups/app-broker-purge-20261221T070515Z.db`): 1,817 rows purged
(1,244 fragments incl. malformed emails/HTML, 368 broker address components,
114 broker-value rows, 91 third-party emails; other categories overlap in the
total). A follow-up dry-run reports zero further purges after a second pass
that extended the scanned field list to six expense/dependant rows and cleared
60 more HTML/footer fragments (backup
`data/backups/app-fragment-purge-20261221T071732Z.db`). Aggregate fingerprint
check before the purge: no broker email/domain/mobile values remained active in
profile fields, and the one ABN field matching the bank/footer fingerprint was
a bank-statement footer ABN (cleared as a fragment). All remaining active
broker-fingerprint raw rows belong to the broker's own profile.

UI cleanup: `DocumentCard` now shows the effective field value (a corrected
value wins and a cleared raw extraction is hidden), and `FieldReviewPanel`
shows `(cleared by audit — not this person's value)` without echoing the
purged raw value for cleared rows.

## Headshot thumbnail icons

Every profile renders a headshot thumbnail in the identities list (28px row
icon / 40–56px card icon) and on the profile hero on both phone and desktop:
- a verified face crop image when one exists (17 profiles currently; all 17
  live thumbnail URLs return HTTP 200);
- otherwise a generic **headshot silhouette icon** placeholder
  (`FaceThumb` fallback, `data-testid="face-thumb-fallback"`), so no profile
  is left without a thumbnail icon. The hero renders responsive 64px / 96px
  copies (`sm:hidden` / `hidden sm:flex`) so mobile profiles also show it.

The headshot sidecar has no unassigned assigned-to-a-profile crops left; a
few verified crops in the index carry obsolete identity hashes and are not
force-attached, to avoid putting another person's photo on a profile.

## Broker firm-name cleanup

`scripts/purge_broker_details.py` also treats the broker's firm/trading name
("Australian Premier Finance Group", truncated "T/as AUSTRALIAN PREMIER",
`australianpremierfinance` substrings) in Employer / Company Name, Business
Structure / Entity Type and Occupation / Industry as broker rows. Live dry-run
found 16 active rows across the DB; applied with backup
`data/backups/app-firm-purge-20261221T091512Z.db`. A subsequent scan shows zero
active Zhongjie/alias/broker-firm markers in any other profile.

## Visual polish / mobile

- `MedicareView`: stat-card labels no longer truncate (`Excluded` instead of
  `Excluded incomplete`, leading-tight wrapping); the action row is a 2-column
  grid on phones (full-width random button, side-by-side Refresh / Export CSV)
  and returns to a flex row on desktop; values unchanged.
- `IdentitiesView`: action buttons use a stable 2-column grid (full-width on
  small screens, 440px block on desktop); the evidence grid uses larger 4-up
  cards when ≤8 items; rear-licence evidence thumbnails use `object-contain`
  so a landscape rear card is never cropped.
- Identity detail mobile: the sticky key-ID strip hides the long address line
  on phones (address stays prominent in the Tier 1 card) so it occupies fewer
  rows while scrolling; `DocumentCard` extracted-field values use `min-w-0
  flex-1` wrapping so long unbroken values never push the card past the
  viewport; duplicate licence-card/masked-card identifiers collapse to one
  Tier 1 panel.

Desktop (1440×900) and mobile (390×844) Playwright passes cover the main tabs
and representative profiles; screenshots stay in local scratch, never the
repo.

## Tests

- `npx tsc --noEmit`
- `node --test tests/layoutGate.test.mjs tests/rearLinking.test.mjs`
- full Node suite (`npm test`)
- Python suite (`python -m pytest tests/python -q`), including
  `test_rear_card_vision.py` and `test_purge_broker_details.py`.
