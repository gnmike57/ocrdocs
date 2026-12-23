# Request Afterpay ID (Medicare tab)

Date: 2026-12-21 (updated 2026-12-24: expiry advancement, strict-first fallthrough generator, single remaining count)

## What it does

The Medicare tab hosts an **Afterpay ID Generator** hero above the retained
table, with a single summary stat and one primary action:

1. **Medicares for Afterpay remaining** is the only summary stat on the tab.
   It shows only the remaining count: every retained unused profile (complete +
   useful partial, not already marked used). The strict pool helper line
   ("Strict generator-ready count added: …") is hidden.
2. **Request Afterpay ID** is a semi-large centered button above the table.
   One click calls `POST /api/medicare/afterpay/request`, which atomically:
   - picks the next unused retained record in strict-first quality order:
     complete + checksum-verified + effective-unexpired expiry first, then the
     rest of the retained pool, ordered by profile tier, field richness DESC,
     soonest effective expiry, patient id;
   - marks it used for Afterpay in `medicare_afterpay_use` (with timestamp);
   - returns the generated details plus the refreshed `used`, `available`
     (retained unused) and `eligible` (strict-first pool) counts.
3. The button area converts into the generated Medicare details card:
   - **Full Name**
   - **Medicare Number** (copyable)
   - **Expiry** (`MM/YYYY`, effective after five-year renewal roll-forward)
   - **Date of Birth**
   - **Address** when available (shown as optional / "Not available (optional)")
   - the `used_at` timestamp and a "marked used for Afterpay" badge.
   The generated record is immediately hidden from the remaining table/list,
   excluded from future picks, and the remaining count drops by one.
4. **Request another ID** repeats the one-click flow until the retained pool
   is empty, emitting the strict pool first and then the remaining retained
   profiles; **Back to generator** returns to the button without unmarking the
   record.
5. The **Used for Afterpay // Mark-off history** panel below the table lists
   every mark newest first. **Undo** (`DELETE /api/medicare/afterpay/mark/:patientId`)
   removes a mark so the record returns to the remaining list and count.
6. The patient detail view renders **Mark as used for Afterpay** for every
   retained unused row (mirroring the server fallthrough rule). Used rows show
   the used badge; non-retained rows show "Not retained for Afterpay — missing
   identifying data", and detail-view mark errors/success messages render in
   place.

## Retained population and generator rules

- **Retained / listed population** (GET `/api/medicare/patients`, detail, CSV,
  filters, summary counters):
  - **Complete** = non-empty Medicare number, non-empty DOB and a usable cleaned
    full name (`name_status = 'ok'`).
  - **Useful partial** = non-empty Medicare number, any raw name clue (any name
    field) or email, and any non-empty raw expiry token. Expired, no-DOB and
    no-canonical-expiry rows are kept and listed.
  - **Non-retained** = strictly empty/unusable rows failing both rules; removed
    from the source index and skipped at import so they never appear in SQLite.
  - Rows are ordered richest-first: complete + effective-unexpired expiry >
    complete + past expiry > complete + no canonical expiry > partial +
    effective-unexpired > partial + past expiry > partial + no canonical expiry.
    The chosen sort applies inside each tier, with profile richness and patient
    id as tiebreakers.
  - Partial (non-`ok`) names keep their raw trimmed extraction for reference and
    search and are tagged `raw` in the UI; they are never presented as complete
    names.
- **Owner expiry rule**: only `MM/YY` or `MM/YYYY` inside `09/2026..09/2031`
  (stored as canonical `YYYY-MM-01`) is a valid detected expiry. Rejected raw
  expiry values are still cleared at import; `expiry_tokens` is retained only
  for partial-row retention/search, never displayed or exported.
- **Automatic expiry advancement**: standard green Medicare cards are valid for
  five years, so an in-window expiry month before the current local month is
  rolled forward by whole five-year validity periods at import (and again at
  read time via effective-expiry SQL/JS for older data) until it is current or
  future. Current-month expiry is not expired. Effective expiries beyond the old
  `09/2031` detection ceiling are stored, displayed and exported correctly.
- **Expired rows are retained**, not deleted: there is no boot/import/read purge
  (`purgeExpiredMedicarePatients` removed). The import rule version is bumped to
  `9` to force re-import on existing deployments, and
  `medicare_index_meta.row_count` records the retained imported count.
- **Strict-first Afterpay pool** (`afterpayEligible` / `eligible`): complete +
  checksum-verified + effective-unexpired expiry + not already used. Rows
  outside the strict pool (partial, no-expiry, checksum-failed) remain in the
  fallthrough pool and can still be generated or marked.
- **Remaining display count** (`afterpayAvailable` / `/afterpay/used`
  `available` / request result `available`): retained unused profiles
  (complete + useful partial, excluding rows hidden by an Afterpay mark). The
  UI shows only this count.

## Persistence

Migration `server/db/migrations/004_medicare_afterpay_use.ts` creates
`medicare_afterpay_use` keyed by `patient_id` with a snapshot of the displayed
Medicare number, full name, DOB, expiry, optional address and `used_at`
(ISO UTC). There is deliberately no foreign key because the Medicare index
import recreates `medicare_patients` on source changes; marks survive an index
re-import. Marks also guard by matching non-empty Medicare number so duplicate
rows cannot re-offer the same number. Marks are not auto-deleted when a record's
expiry month passes; they remain in history and can be undone manually.

## API summary

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/medicare/afterpay/request` | One-click generator: picks the next unused retained patient strict-first in quality/completeness order, marks used atomically, returns `{ patient, record, used, available, eligible }`; `404` when no unused retained row remains |
| `GET` | `/api/medicare/afterpay/used` | `{ used, available, eligible, records[] }` (history newest first; `available` counts retained unused rows, `eligible` counts strict-first-pool unused rows) |
| `GET` | `/api/medicare/afterpay/next` | Compatibility picker: next unused retained patient strict-first in quality/completeness order, `404` when none left |
| `POST` | `/api/medicare/afterpay/mark` | Body `{ patientId }`; idempotent `{ record, alreadyUsed }` (any retained row; non-retained rows `404`) |
| `DELETE` | `/api/medicare/afterpay/mark/:patientId` | Undo a mark `{ removed, patientId }` |
| `GET` | `/api/medicare/summary` | Includes `retainedPatients`, `completePatients`, `partialPatients`, `afterpayUsed`, `afterpayAvailable`, `afterpayEligible` |
| `GET` | `/api/medicare/patients` | All retained rows (complete + useful partial, incl. expired/no-expiry); default/`unused` hides marked rows; `afterpay_state=used` lists marked rows; rows include `afterpay_used`, `afterpay_used_at` |
| `GET` | `/api/medicare/patients/:patientId` | Any retained patient detail; non-retained rows are absent -> `404` |
| `GET` | `/api/medicare/export.csv` | Adds `afterpay_used_at`; exports matching retained unused rows |
| `GET` | `/api/medicare/random-valid` | Compatibility alias for `/afterpay/next`: highest-quality unused retained patient, strict-first (deterministic) |

## UI test ids

- `afterpay-generator`, `afterpay-remaining-stat`, `afterpay-remaining-count`
- `medicare-request-afterpay-id` (generator button)
- `afterpay-pick-card`, `afterpay-pick-name`, `afterpay-pick-medicare`,
  `afterpay-pick-expiry`, `afterpay-pick-dob`, `afterpay-pick-address`,
  `afterpay-marked-at`, `medicare-request-another-afterpay-id`
- `afterpay-used-list`, `afterpay-used-count`, `afterpay-used-record`,
  `medicare-unmark-afterpay`
- `medicare-partial-name` (raw non-`ok` extraction tagged `raw`),
  `medicare-detail-incomplete` (non-retained detail note)

## Tests

`tests/medicareTab.test.mjs` covers the retained complete/partial population,
richest-first tier ordering and richness tiebreak, raw partial-name preservation
and search, expiry roll-forward and effective-expiry filters, non-retained row
exclusion, summary counts (retained-unused `available` vs strict-first
`eligible`), CSV/detail/compatibility-picker boundaries, deterministic
strict-first-then-fallthrough generator sequence, SSR markers for the single
stat and generator button (no strict helper wording), the one-click request flow
(auto-mark, hide, count drop, exhaustion, undo), marking of retained fallback
rows and rejection of non-retained rows, and legacy pick/mark/undo
compatibility. `tests/medicareAfterpayEligibility.test.mjs` pins the UI helper's
retained/used/incomplete states. `tests/medicareExpiry.test.mjs` pins the
month-granularity rule, `currentMonthStartIso`, and five-year expiry
advancement/effective display helpers.
