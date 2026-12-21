# Tracked Afterpay Use (Medicare tab)

Date: 2026-12-21

## What it does

The Medicare tab now has a **Tracked Afterpay Use** system that replaces the
old "Choose random valid Medicare" button/flow on the page:

1. Press **Tracked Afterpay Use** in the Medicare header. It calls
   `GET /api/medicare/afterpay/next` and returns a random unused,
   checksum-verified, complete Medicare record with a valid in-window expiry
   (address remains optional).
2. The tracker panel displays only the fields needed for the Afterpay step:
   - **Full Name**
   - **Medicare Number**
   - **Expiry**
   - **Date of Birth**
   - **Address** when available (shown as optional / "Not available (optional)")
   The picker and `Available` count only include records that have all four
   required facts (Medicare number, full name, DOB, valid expiry), so the
   expiry slot is never empty for a picked record.
3. Press **Mark as used for Afterpay** (`POST /api/medicare/afterpay/mark`).
   The mark is stored persistently and the record appears in the tracked-used
   history below with its timestamp; the button flips to **Used for Afterpay**
   and the record is excluded from future picks.
4. Marked records can be removed with **Undo** in the history
   (`DELETE /api/medicare/afterpay/mark/:patientId`), making them available
   again.

The panel shows live **Used** and **Available** counts. The Medicare table
shows an **afterpay used** badge on marked rows, the filter row has an
**Afterpay** selector (All / Not used for Afterpay / Used for Afterpay), and
opening a row's detail view shows its Afterpay status with a mark button when
unused.

## Persistence

Migration `server/db/migrations/004_medicare_afterpay_use.ts` creates
`medicare_afterpay_use` keyed by `patient_id` with a snapshot of the displayed
Medicare number, full name, DOB, expiry, optional address and `used_at`
(ISO UTC). There is deliberately no foreign key because the Medicare index
import recreates `medicare_patients` on source changes; marks survive an index
re-import. Marks also guard by matching non-empty Medicare number so duplicate
rows cannot re-offer the same number.

## API summary

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/medicare/afterpay/used` | `{ used, available, records[] }` (history newest first) |
| `GET` | `/api/medicare/afterpay/next` | Random unused valid complete patient with a valid expiry, `404` when none left |
| `POST` | `/api/medicare/afterpay/mark` | Body `{ patientId }`; idempotent `{ record, alreadyUsed }` (requires complete + valid expiry) |
| `DELETE` | `/api/medicare/afterpay/mark/:patientId` | Undo a mark `{ removed, patientId }` |
| `GET` | `/api/medicare/summary` | Includes `afterpayUsed`, `afterpayAvailable` |
| `GET` | `/api/medicare/patients` | Supports `afterpay_state=all\|unused\|used`; rows include `afterpay_used`, `afterpay_used_at` |
| `GET` | `/api/medicare/export.csv` | Adds `afterpay_used_at` column |

The old `GET /api/medicare/random-valid` endpoint remains for compatibility,
but the MedicareView button no longer uses it; the UI button/test id is
`medicare-afterpay-use`.

## Tests

`tests/medicareTab.test.mjs` covers the pick → display contract, mark
idempotency, detail/list/filter/summary updates, exhaustion (`404` after all
valid records are marked), validation errors and undo. SSR asserts the old
button is gone and the new button/panel/hint render.
