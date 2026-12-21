# Request Afterpay ID (Medicare tab)

Date: 2026-12-21

## What it does

The Medicare tab hosts an **Afterpay ID Generator** hero above the remaining
table, with a single summary stat and one primary action:

1. **Medicares for Afterpay remaining (with EXP)** is the only summary stat on
   the tab. It counts listed, checksum-verified Medicare records not yet marked
   as used for Afterpay.
2. **Request Afterpay ID** is a semi-large centered button above the table.
   One click calls `POST /api/medicare/afterpay/request`, which atomically:
   - picks a random unused, checksum-verified, complete record with a valid,
     unexpired in-window expiry;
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
   checksum-verified, unexpired, unused rows (mirroring the server eligibility
   rule). Unverified rows show an explicit ineligible message, and detail-view
   mark errors/success messages render in place.

## Expiry-only population and deletion

- The visible Medicare population is **complete rows carrying a valid,
  unexpired expiry**:
  - complete = non-empty Medicare number, DOB and usable full name;
  - valid expiry = owner rule `MM/YY` or `MM/YYYY` inside `09/2026..09/2031`
    (stored as canonical `YYYY-MM-01`);
  - unexpired compared at **month granularity in local time**: the current
    month is not expired (`expiry_best_date >= start of current local month`).
- **No-expiry rows** (`has_expiry = 0` / empty expiry) are hidden and excluded
  everywhere: list, filters, detail route, CSV export, random-valid picker and
  Afterpay counters. They are retained in SQLite but never surfaced.
- **Expired rows** (expiry month strictly before the current local month) are
  **deleted from SQLite** — patients, source rows and stale Afterpay marks —
  on boot/sync, on import (never re-inserted), and on API reads via
  `purgeExpiredMedicarePatients` so a month rollover takes effect without a
  data change. A runtime purge updates `medicare_index_meta.row_count` in the
  same transaction so `/api/health` stays matched (`sourceRows` and no
  `medicare_metadata_count_mismatch` warning). The import rule version is
  bumped to `7` to force re-import on existing deployments.

## Persistence

Migration `server/db/migrations/004_medicare_afterpay_use.ts` creates
`medicare_afterpay_use` keyed by `patient_id` with a snapshot of the displayed
Medicare number, full name, DOB, expiry, optional address and `used_at`
(ISO UTC). There is deliberately no foreign key because the Medicare index
import recreates `medicare_patients` on source changes; marks survive an index
re-import. Marks also guard by matching non-empty Medicare number so duplicate
rows cannot re-offer the same number. Marks whose snapshot expiry month has
passed are removed with the expired-record cleanup.

## API summary

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/medicare/afterpay/request` | One-click generator: picks random unused eligible patient, marks used atomically, returns `{ patient, record, used, available }`; `404` when none left |
| `GET` | `/api/medicare/afterpay/used` | `{ used, available, records[] }` (history newest first) |
| `GET` | `/api/medicare/afterpay/next` | Compatibility picker: random unused eligible patient, `404` when none left |
| `POST` | `/api/medicare/afterpay/mark` | Body `{ patientId }`; idempotent `{ record, alreadyUsed }` (requires complete + checksum-verified + valid unexpired expiry) |
| `DELETE` | `/api/medicare/afterpay/mark/:patientId` | Undo a mark `{ removed, patientId }` |
| `GET` | `/api/medicare/summary` | Includes `afterpayUsed`, `afterpayAvailable` (legacy counters retained) |
| `GET` | `/api/medicare/patients` | Eligible expiry rows only; default/`unused` hides marked rows; `afterpay_state=used` lists marked rows; rows include `afterpay_used`, `afterpay_used_at` |
| `GET` | `/api/medicare/patients/:patientId` | Listed patient detail (complete + valid unexpired expiry); used rows remain readable; no-expiry/expired/incomplete -> `404` |
| `GET` | `/api/medicare/export.csv` | Adds `afterpay_used_at`; only listed unused rows |
| `GET` | `/api/medicare/random-valid` | Compatibility picker: listed checksum-verified patient |

## UI test ids

- `afterpay-generator`, `afterpay-remaining-stat`, `afterpay-remaining-count`
- `medicare-request-afterpay-id` (generator button)
- `afterpay-pick-card`, `afterpay-pick-name`, `afterpay-pick-medicare`,
  `afterpay-pick-expiry`, `afterpay-pick-dob`, `afterpay-pick-address`,
  `afterpay-marked-at`, `medicare-request-another-afterpay-id`
- `afterpay-used-list`, `afterpay-used-count`, `afterpay-used-record`,
  `medicare-unmark-afterpay`

## Tests

`tests/medicareTab.test.mjs` covers the expiry-only listed population,
no-expiry hiding, expired-record deletion (including pre-existing SQLite rows,
sources and Afterpay marks), CSV/detail/random-valid boundaries, SSR markers
for the single stat and generator button, the one-click request flow
(auto-mark, hide, count drop, exhaustion, undo), and legacy pick/mark/undo
compatibility. `tests/medicareExpiry.test.mjs` pins the month-granularity rule
including `currentMonthStartIso`.
