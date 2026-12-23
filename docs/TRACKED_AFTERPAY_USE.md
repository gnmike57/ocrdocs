# Request Afterpay ID (Medicare tab)

Date: 2026-12-21 (updated 2026-12-23: retained partial/expired population)

## What it does

The Medicare tab hosts an **Afterpay ID Generator** hero above the retained
table, with a single summary stat and one primary action:

1. **Medicares for Afterpay remaining (with EXP)** is the only summary stat on
   the tab. It counts unused records meeting the strict Afterpay rule: complete
   (Medicare number, DOB and usable cleaned full name), checksum-verified
   (`medicare_valid = 1`), and carrying a valid, unexpired expiry. Partial and
   expired retained rows are listable but excluded from this count.
2. **Request Afterpay ID** is a semi-large centered button above the table.
   One click calls `POST /api/medicare/afterpay/request`, which atomically:
   - picks a random unused strict-eligible record with a valid, unexpired
     in-window expiry;
   - marks it used for Afterpay in `medicare_afterpay_use` (with timestamp);
   - returns the generated details plus the refreshed `used` and `available`
     counts.
3. The button area converts into the generated Medicare details card:
   - **Full Name**
   - **Medicare Number** (copyable)
   - **Expiry** (`MM/YYYY`)
   - **Date of Birth**
   - **Address** when available (shown as optional / "Not available (optional)")
   - the `used_at` timestamp and a "marked used for Afterpay" badge.
   The generated record is immediately hidden from the remaining table/list,
   excluded from future picks, and the remaining count drops by one.
4. **Request another ID** repeats the one-click flow until the pool is empty;
   **Back to generator** returns to the button without unmarking the record.
5. The **Used for Afterpay // Mark-off history** panel below the table lists
   every mark newest first. **Undo** (`DELETE /api/medicare/afterpay/mark/:patientId`)
   removes a mark so the record returns to the remaining list and count.
6. The patient detail view only renders **Mark as used for Afterpay** for
   strict-eligible, unused rows (mirroring the server eligibility rule).
   Partial profiles show a "Partial profile — not eligible for Afterpay" note,
   unverified rows show an explicit checksum ineligible message, expired/no-expiry
   rows show an expiry ineligible message, and detail-view mark errors/success
   messages render in place.

## Retained population vs strict Afterpay eligibility

- **Retained / listed population** (GET `/api/medicare/patients`, detail, CSV,
  filters, summary counters):
  - **Complete** = non-empty Medicare number, non-empty DOB and a usable cleaned
    full name (`name_status = 'ok'`).
  - **Useful partial** = non-empty Medicare number, any raw name clue (any name
    field) or email, and any non-empty raw expiry token. Expired, no-DOB and
    no-canonical-expiry rows are kept and listed.
  - **Non-retained** = strictly empty/unusable rows failing both rules; removed
    from the source index and skipped at import so they never appear in SQLite.
  - Rows are ordered richest-first: complete + unexpired canonical expiry >
    complete + expired > complete + no canonical expiry > partial + unexpired >
    partial + expired > partial + no canonical expiry. The chosen sort applies
    inside each tier, with profile richness and patient id as tiebreakers.
  - Partial (non-`ok`) names keep their raw trimmed extraction for reference and
    search and are tagged `raw` in the UI; they are never presented as complete
    names or treated as complete for completeness/Afterpay checks.
- **Owner expiry rule**: only `MM/YY` or `MM/YYYY` inside `09/2026..09/2031`
  (stored as canonical `YYYY-MM-01`) is a valid canonical expiry. Rejected raw
  expiry values are still cleared at import; `expiry_tokens` is retained only
  for partial-row retention/search, never displayed or exported.
- **Expired rows are retained**, not deleted: expiry month strictly before the
  current local month is ordered after unexpired rows, matched by
  `expiry_state=expired`, and excluded from strict Afterpay eligibility. There is
  no boot/import/read purge (`purgeExpiredMedicarePatients` removed). The import
  rule version is bumped to `8` to force re-import on existing deployments, and
  `medicare_index_meta.row_count` records the retained imported count.
- **Strict Afterpay eligibility** (random-valid, `/afterpay/next`, mark,
  `/afterpay/request`, `afterpayAvailable`, UI mark action): complete +
  checksum-verified + valid unexpired expiry + not already used. Partial,
  expired, no-expiry and checksum-failed retained rows are never picked or
  marked.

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
| `POST` | `/api/medicare/afterpay/request` | One-click generator: picks random unused strict-eligible patient, marks used atomically, returns `{ patient, record, used, available }`; `404` when none left |
| `GET` | `/api/medicare/afterpay/used` | `{ used, available, records[] }` (history newest first; `available` counts strict-eligible unused rows) |
| `GET` | `/api/medicare/afterpay/next` | Compatibility picker: random unused strict-eligible patient, `404` when none left |
| `POST` | `/api/medicare/afterpay/mark` | Body `{ patientId }`; idempotent `{ record, alreadyUsed }` (requires complete + checksum-verified + valid unexpired expiry) |
| `DELETE` | `/api/medicare/afterpay/mark/:patientId` | Undo a mark `{ removed, patientId }` |
| `GET` | `/api/medicare/summary` | Includes `retainedPatients`, `completePatients`, `partialPatients`, `afterpayUsed`, `afterpayAvailable` |
| `GET` | `/api/medicare/patients` | All retained rows (complete + useful partial, incl. expired/no-expiry); default/`unused` hides marked rows; `afterpay_state=used` lists marked rows; rows include `afterpay_used`, `afterpay_used_at` |
| `GET` | `/api/medicare/patients/:patientId` | Any retained patient detail; non-retained rows are absent -> `404` |
| `GET` | `/api/medicare/export.csv` | Adds `afterpay_used_at`; exports matching retained unused rows |
| `GET` | `/api/medicare/random-valid` | Compatibility picker: random strict-eligible patient |

## UI test ids

- `afterpay-generator`, `afterpay-remaining-stat`, `afterpay-remaining-count`
- `medicare-request-afterpay-id` (generator button)
- `afterpay-pick-card`, `afterpay-pick-name`, `afterpay-pick-medicare`,
  `afterpay-pick-expiry`, `afterpay-pick-dob`, `afterpay-pick-address`,
  `afterpay-marked-at`, `medicare-request-another-afterpay-id`
- `afterpay-used-list`, `afterpay-used-count`, `afterpay-used-record`,
  `medicare-unmark-afterpay`
- `medicare-partial-name` (raw non-`ok` extraction tagged `raw`),
  `medicare-detail-incomplete` (partial detail ineligible note)

## Tests

`tests/medicareTab.test.mjs` covers the retained complete/partial population,
richest-first tier ordering and richness tiebreak, raw partial-name preservation
and search, expired/no-expiry/no-DOB listing and filters, non-retained row
exclusion, summary counts, CSV/detail/random-valid boundaries, SSR markers for
the single stat and generator button, the one-click request flow (auto-mark,
hide, count drop, exhaustion, undo), strict rejection of partial/expired rows
for marking, and legacy pick/mark/undo compatibility.
`tests/medicareAfterpayEligibility.test.mjs` pins the UI helper's complete +
checksum + expiry + used states. `tests/medicareExpiry.test.mjs` pins the
month-granularity rule including `currentMonthStartIso`.
