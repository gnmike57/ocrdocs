# Medicare tab fixes — clean real names, complete rows, expiry featured, random valid picker

> **Superseded 2026-12-23 (retention update):** the Medicare tab now retains complete
> rows **and** useful partial profiles (Medicare number + name clue + any expiry token),
> including expired/no-DOB/no-canonical-expiry rows, ordered richest-first with partial
> and expired profiles last (past expiry months roll forward in five-year card
> validity steps). Raw partial names are preserved for reference/search and
> marked non-`ok`; Afterpay generation is strict-first with fallthrough: complete,
> checksum-verified, effective-unexpired records are emitted first in
> deterministic quality/completeness order, then the remaining retained unused
> profiles. Any retained row is markable, and the displayed remaining count covers
> retained unused profiles while the strict pool size is hidden from the tab. The
> measurements and old exclusion rules below describe the earlier 2026-12-21
> build. See `README.md` and `docs/TRACKED_AFTERPAY_USE.md` for the current
> population and generator rules.

**Status (historical):** implemented, tested, deployed and screenshot-verified on the GX10, 2026-12-21
**Code build:** `a142cb1` (docs-only commit on top is the deployed tip, code-identical)
**Scope:** `src/utils/medicareName.ts` (new), `src/utils/medicareFields.ts` (new),
`server/services/medicareService.ts`, `src/components/MedicareView.tsx`,
`server.ts`, `src/types.ts`, `tests/medicareTab.test.mjs`.
**Privacy:** all figures below are aggregates. No patient names, DOB values, Medicare
numbers, source filenames or other PHI appear in this document, tests or commits.

---

## 1. What was wrong (measured on the 3,592-row archive index)

- **570 rows were listed as having a "full name", but 435 of them were not names.**
  The upstream extraction concatenated form labels into `full_name` (patterns like
  `Title Mr First Name …`, `Mother Parent DOB`, `W W Patient Address`, `Copy Parent Ws`)
  while still marking `name_status = 'ok'`. Only 135 of the 570 actually contained a
  usable full name. A second pass found 25 further prose/heading rows whose cleaned
  tokens were all lowercase sentences or document headings/credentials (e.g. lowercase
  fragments, `Summary Printed`, practitioner-header wording) — and rows with trailing
  address/qualification artifacts (`Po Box`, `Unit`, `Fresh`, `FRACP`, `MBBS`,
  `Neurology`).
- **Name fields were mis-assigned**: upstream `given_name`/`middle_names`/`surname`
  were positional tokens of the polluted string, not real name parts.
- **Detail fields exposed label/OCR junk**: `address_full` could be `Medicare: …`;
  `referrer`/`tests` could be fragments like `ing`; `expiry_tokens` (raw, possibly
  rejected expiry values) was rendered in the detail panel, against the owner rule.
- **Display issues**: names contained labels; DOB displayed ISO `YYYY-MM-DD`; expiry
  rendered as `09/20263mo ago` (no separator); 570 rows were listed even though most
  had no real full name.

## 2. What was implemented

### 2.1 Name sanitisation (`src/utils/medicareName.ts`)

`cleanMedicareName(rawFullName, rawTitle, upstreamStatus)`:

- strips honorifics (`Mr`, `Mrs`, `Ms`, `Miss`, `Master`, `Dr`) into a canonical
  title and removes form-label/relative/address/credential artifact tokens
  (`Title`, `First`, `Name`, `Surname`, `Given`, `Middle`, `Mother`, `Father`,
  `Parent`, `DOB`, `Date`, `Birth`, `Patient`, `Address`, `Copy`, `WS`, `Details`,
  `Card`, `Medicare`, `Number`, `Summary`, `Printed`, `Unit`, `Fresh`, `Po`, `Box`,
  `Fracp`, `Frcp`, `MBBS`, `Neurology`, `Clinic`, etc.);
- requires **at least two real name tokens**, each matching `[A-Za-z][A-Za-z'’-]*`,
  starting with a capital letter (all-lowercase rows are prose fragments from source
  documents and are rejected), not all initials, not over-long;
- normalises ALL-CAPS tokens to title case (`O'BRIEN → O'Brien`, `MARY-JANE → Mary-Jane`);
- returns cleaned `displayName` (`[Title] Given [Middle] Surname`), `givenName`,
  `middleNames`, `surname`, `title`, and `status`: `ok` only when a full real name
  exists; otherwise `missing` / `incomplete` / upstream `suspect` / `form_label`;
- the importer stores cleaned fields and builds the search haystack from them, so raw
  label artifacts are neither shown nor searchable.

### 2.2 Free-text field cleanup (`src/utils/medicareFields.ts`)

- `cleanMedicareAddress`: drops label fragments (`Medicare: …`, `Patient …`, etc.).
- `cleanMedicareFreeText`: drops empty/too-short/junk fragments (`ing`, `nil`, `n/a`,
  `details`, label text) from `referrer`, `tests`, `diagnoses`.
- `parseMedicareAddressLocation`: when suburb/state/postcode are blank, fills them from
  a well-formed address ending (e.g. `..., Singleton NSW 2330`); fills 33 states,
  44 postcodes, 31 suburbs across the listed set.

### 2.3 Medicare service (`server/services/medicareService.ts`)

- Import rule version bumped (`5 → 6`) so the cleaned fields are re-imported even
  though the source JSON bytes were unchanged.
- Completeness rule unchanged and unconditional:
  `medicare_number <> '' AND dob_iso <> '' AND name_status = 'ok' AND full_name <> ''`.
  Only clean real full names now earn `name_status = 'ok'`, so rows without a real
  full name are excluded from list, CSV, summary counts and detail (404).
- Expiry-featured ordering (expiry rows first, soonest expiry first within the chosen
  sort, no-expiry rows last) and the random-valid endpoint remain as previously shipped.

### 2.4 Medicare UI (`src/components/MedicareView.tsx`)

- Table now lists only the **133** clean complete rows:
  `Listed patients 133 · With expiry 30 · No expiry 103 · Verified 133 ·
  Expiring ≤3mo 1 · Expired 4 · Expiry rejected 65 · Excluded incomplete 3459`.
- Names render as clean proper names (`Mr`/`Mrs`/`Ms`/`Miss`/`Master` preserved when
  present; artifact labels removed; all-caps title-cased); no "name unavailable" rows
  remain on the tab.
- DOB renders as `DD/MM/YYYY` in the table, detail cards and correlated-expiry panel.
- Expiry renders with an explicit separator and readable status:
  `09/2026 · expired 3mo ago`, `12/2026 · this month`, `01/2027 · in 1mo`; tooltips
  no longer use raw expiry words.
- Detail view no longer renders raw `expiry_tokens`; it shows accepted best date,
  computed status and precision. Correlated-expiry panel shows Name, DOB, Medicare and
  Expiry together for expiry-featured rows.
- `Choose random valid Medicare` picks a uniformly random complete, checksum-verified
  patient and opens their detail view (with correlated-expiry panel when applicable).
- Obsolete filters for impossible states (No Medicare, Name quality, failure-only) were
  removed earlier; summary tiles use the complete-row counts.

## 3. Measured live on `ocr.local` (deployed build)

```json
{
  "summary": {
    "patients": 3592,
    "completePatients": 133,
    "completeWithExpiry": 30,
    "completeWithoutExpiry": 103,
    "completeVerified": 133,
    "completeExpiringSoon": 1,
    "completeExpired": 4,
    "excludedIncomplete": 3459,
    "expiryCensus": {"valid": 474, "absent": 3053, "malformed": 0, "beforeWindow": 49, "afterWindow": 16, "rejected": 65}
  },
  "list": {
    "total": 133,
    "all_complete": true,
    "clean_names": 133,
    "bad_name_tokens": 0,
    "form_word_names": 0,
    "featured_true": 30,
    "featured_false": 103,
    "featured_then_plain": true,
    "with_expiry_sorted_asc": true
  },
  "field_cleanliness": {
    "address_label_junk": 0,
    "referrer_junk": 0,
    "tests_junk": 0,
    "diagnoses_junk": 0,
    "with_state": 33,
    "with_postcode": 44,
    "with_suburb": 31
  },
  "random_valid": {"statuses": {"200": 10}, "valid_clean_complete": 10, "distinct": 8},
  "excluded_detail_status": 404,
  "csv": {"status": 200, "lines_incl_header": 134}
}
```

`name_status` DB distribution after rule version 6:
`ok 578` (all archives with a cleaned full name, regardless of Medicare/DOB),
`incomplete 311`, `missing 588`, `suspect 489`, `form_label 1626`.
(Only the 133 with Medicare number + DOB + `ok` name are listed.)

## 4. Screenshot verification (multiple profiles)

Playwright captured 1440×900 screenshots into the local scratch folder
`%TEMP%\opencode\medicare-screens` (never committed — screenshots contain real PHI):

- `01-medicare-list-viewport.png`, `02-medicare-list-full.png` — page 1 (50 rows:
  30 expiry-featured + 20 no-expiry; all 50 clean names, DD/MM/YYYY DOBs, 8+ digit
  Medicare numbers, expiry separator/status).
- `07-medicare-list-page2.png` — page 2 (50 no-expiry rows, all clean).
- `08-medicare-list-page3.png` — page 3 (33 rows, all clean).
- `03-profile-expiry-first.png`, `03b-profile-expiry-first-full.png` — expiry profile
  detail with correlated-expiry panel (Name / DOB / Medicare / Expiry) and no raw
  tokens.
- `04-profile-titled-expiry.png` — titled expiry profile detail; cleaned address and
  free-text fields render as `—` instead of label junk.
- `05-profile-no-expiry.png` — no-expiry profile detail (no correlated panel).
- `06-profile-random-valid.png` — result of `Choose random valid Medicare`.

Automated DOM assertions on those captures: page-1 50/50 clean names, 50/50
DD/MM/YYYY DOBs, 50/50 Medicare numbers, 30/30 featured expiry cells match
`MM/YYYY · status`, 0 raw-token labels, summary tiles show 133 / 30, every captured
detail passes clean-name + DD/MM/YYYY + no-raw-tokens checks, **0 page errors**.
Visual inspection of the viewport, full-list pages 1–3 and the detail screenshots
confirmed the cleaned names, date/expiry formatting and absence of label artifacts.

## 5. Tests

`tests/medicareTab.test.mjs` synthetic 20-row fixture covers:

- name cleaning: `Pauline PATIENT Winstanley → Pauline Winstanley`,
  `Mr Ross PATIENT Howard → Mr Ross Howard` (title/given/surname),
  `JAIDEN JEYNES Patient Address → Jaiden Jeynes`,
  `Mrs Sarah Clements Po Box → Mrs Sarah Clements`,
  `Rose Beverley Unit → Rose Beverley`;
- exclusion of `Title Mr First Name Joel` (single token remain),
  `Mother Parent DOB` (none), lowercase prose sentence, `Summary Printed`,
  `Fracp Hunter Neurology Mbbs`; excluded rows 404 by id and absent from CSV;
- strict ordering: expiry-featured rows first soonest-first, no-expiry rows last under
  asc/desc sorts; filters `with`/`without`; summary counts (20 total / 10 complete /
  4 with expiry / 6 without / 9 verified / 10 excluded);
- random-valid returns only complete checksum-verified rows (8 picks);
- CSV contains only complete rows, cleaned names, no artifacts;
- free-text cleanup and address location backfill (state NSW, postcode 2330, suburb Singleton);
- SSR render exposes `Choose random valid Medicare` and the cleaned header copy.

Run: `node --test tests/medicareTab.test.mjs tests/medicareExpiry.test.mjs` →
**22/22 pass**, exit 0; `npx tsc --noEmit` clean.
Final combined regression on the merged tree (`identifierBbox`, `layoutGate`,
`medicareTab`, `rearLinking`) → **19/19 pass** (see final run).
