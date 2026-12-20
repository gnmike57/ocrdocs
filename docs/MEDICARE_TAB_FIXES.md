# Medicare tab fixes — complete rows only, expiry featured first, random valid picker

**Status:** implemented, tested and deployed on the GX10 (code build `03c22b3`), 2026-12-21
**Scope:** `server/services/medicareService.ts`, `server.ts`, `src/components/MedicareView.tsx`,
`src/types.ts`, new test `tests/medicareTab.test.mjs`.
**Privacy:** all figures below are aggregates. No patient names, DOB values, Medicare
numbers, source filenames or other PHI appear in this document, tests or logs.

---

## 1. What the owner asked for → what shipped

| Requirement | Implementation |
|---|---|
| **Only rows with ALL of a Medicare number, DOB and full name** | `MEDICARE_COMPLETE_ROW_SQL = "medicare_number <> '' AND dob_iso <> '' AND name_status = 'ok' AND full_name <> ''"` is applied unconditionally in `buildFilters()` (list, CSV export, counts) and in `getMedicarePatient()` (detail route returns 404 for incomplete rows). The summary reports `completePatients`, `excludedIncomplete`, and complete-aware counts. UI header explains the rule; impossible filters (No Medicare / Name quality / Checksum-failed only) were removed. |
| **Rows with expiries featured first, those without shown last** | Every list/export query orders by `CASE WHEN expiry_best_date <> '' THEN 0 ELSE 1 END ASC` before the chosen sort, so expiry rows always lead and no-expiry rows are always last even when the user sorts by another column. Default sort is now `expiry_best_date ASC` (soonest expiry first). Rows expose `expiry_featured`; the table highlights them (`data-expiry-featured="true"`, amber left border) with a `featured expiry` badge, and `Expiry` filter options name the grouping (`Has expiry (featured first)` / `No expiry (shown last)`). |
| **Fixed in all ways** | Summary tiles rebuilt for the listed population: Listed patients (complete), With expiry (featured), No expiry (last), Verified, Expiring ≤3mo, Expired, Expiry rejected, Excluded incomplete — each count computed over complete rows except the deliberately raw-corpus `Expiry rejected` census. CSV export uses the same complete filter + featured-first ordering; `/api/medicare/patients/:id` cannot expose an excluded row; old filter UI removed; test file `tests/medicareTab.test.mjs` pins all rules via a synthetic 9-row index + API + SSR render. |
| **Button called "Choose random valid Medicare"** | Header button (`data-testid="medicare-random-valid"`, visible label `Choose random valid Medicare`) calls new `GET /api/medicare/random-valid` → `getRandomValidMedicarePatient()`: uniformly random `ORDER BY RANDOM()` among complete rows with `medicare_valid = 1`. The response is the full patient incl. sources and opens the detail view. |
| **Medicares with correlating expiry shown with name and DOB too** | Every expiry-featured row carries its full name and DOB columns in the table; the detail view shows a highlighted **Correlated expiry — name, DOB & Medicare** panel (`data-testid="medicare-correlated-expiry"`) whenever the selected patient has a valid in-window expiry (e.g. after the random button picks one), with Name, DOB, Medicare number and Expiry (`MM/YYYY`) in one block. |

Existing expiry-window rule (only `MM/YY`/`MM/YYYY` inside `09/2026..09/2031`,
month granularity) is preserved unchanged in `src/utils/medicareExpiry.ts`.

## 2. Measured live on `ocr.local` (build `03c22b3`)

Aggregate API probe against the live 3,592-row Medicare index:

```json
{
  "summary": {
    "patients": 3592,
    "completePatients": 570,
    "completeWithExpiry": 255,
    "completeWithoutExpiry": 315,
    "completeVerified": 570,
    "completeExpiringSoon": 19,
    "completeExpired": 25,
    "excludedIncomplete": 3022,
    "expiryCensus": {"valid": 474, "absent": 3053, "malformed": 0, "beforeWindow": 49, "afterWindow": 16, "rejected": 65}
  },
  "list?limit=500": {
    "total": 570,
    "returned": 500,
    "all_complete": true,
    "featured_true": 255,
    "featured_false": 245,
    "featured_then_plain": true,
    "with_expiry_sorted_asc": true,
    "default_sort": "expiry_best_date"
  },
  "paging": {"p1_all_featured": true, "p2_first_featured": true},
  "random_valid": {"statuses": {"200": 8}, "valid_complete": 8, "distinct_picks": 8, "with_expiry_picks": 4},
  "incomplete_detail_status": 404,
  "csv": {"status": 200, "content_type": "text/csv; charset=utf-8", "lines_incl_header": 571}
}
```

- **570 of 3,592** archive patients have all three facts and are listed; **3,022**
  incomplete rows are excluded (255 with expiry lead the tab, 315 without follow).
- Default list order: all 255 `expiry_featured=true` rows first in ascending expiry
  date order, then the 315 no-expiry rows; page 2 continues the featured block.
- Random picker: 8/8 calls returned a complete checksum-verified patient (8
  distinct picks, 4 of them expiry-featured).
- Detail route for an excluded row returns **404**; CSV export has header + 570
  data rows.

### Live UI probe (Playwright, 1440×900)

| Check | Result |
|---|---|
| First page rows rendered | 50 rows; **50 / 50** have `data-expiry-featured="true"` and a `featured expiry` badge |
| Every rendered row has name + Medicare number + DOB | **50 / 50** valid |
| `Choose random valid Medicare` button present | true (opened correlated-expiry detail within 4 attempts; Name/DOB/Medicare/`MM/YYYY` all rendered) |
| Old impossible filters (`Name quality`, `No Medicare`) removed | true |
| Header rule text present (`all of a Medicare number, a DOB and a full name`) | true |
| Summary counts 570 / 255 present in page text | true |
| Page errors | **0** |

## 3. Tests

`tests/medicareTab.test.mjs` (synthetic 9-row index: 5 complete incl. 1
checksum-failed, 4 incomplete; expiry rows and no-expiry rows):

- list contains only the 5 complete rows, ordered `[p2 (2026-11), p1 (2030-05),
  p3, p4, p9]` with `expiry_featured` `[true, true, false, false, false]`;
- expiry grouping holds under ascending/descending `patient_id` sort and
  `expiry_state=with/without` filters; conflicting `medicare_state=absent`
  returns 0;
- summary complete counts (5 listed, 2 with expiry, 3 without, 4 verified,
  4 excluded);
- detail route 404 for incomplete row, 200 with sources for complete;
- `random-valid` returns only complete checksum-verified patients (8 picks);
- CSV export contains only the 5 complete rows in featured-first order;
- `MedicareView` SSR render includes the `Choose random valid Medicare` button
  label, test id, and the completeness rule text.

Run: `node --test tests/medicareTab.test.mjs tests/medicareExpiry.test.mjs`
→ **22/22 pass**, exit 0; combined with `layoutGate`, `rearLinking` and
`identityConsolidationApi` → **20/20 pass** (after removing a Windows
`--test-force-exit` libuv flake; see log), `npx tsc --noEmit` clean.
