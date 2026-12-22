# Critical fields review runbook

Purpose: clear the `critical_fields_need_review` warning reported by
`/api/health` without fabricating or losing values. The audit classifies
persisted DOB, BSB, and Australian bank account values by shape
(`scripts/critical_field_rules.py`). Invalid rows are retained for human
review; this runbook describes how to review them in the UI and refresh the
audit afterwards.

Privacy rule: never copy real patient/field values, names, document ids, or
filenames into chat, commits, docs, tests, or terminal evidence. The operator
UI shows values only in the private browser session; all commands below report
aggregate counts only.

## Current baseline (2026-12-22)

- `/api/health`: top-level `status: ok`, `data.status: degraded`,
  `warnings: ["critical_fields_need_review"]`.
- `criticalFields`: `valid: 1518`, `invalid: 145`, `protectedInvalid: 0`,
  `empty: 23065`.
- Invalid breakdown: DOB shape 103, Australian bank account shape 40, BSB
  shape 2.

## Execution result (2026-12-22)

- The review queue was deployed and processed end-to-end. The initial audit
  table had 145 invalid rows; the first full audit re-scan surfaced 45
  additional invalid rows that had not been in the stale audit table, so 190
  findings were reviewed in total.
- Deterministic formatting-only normalization corrected 47 values (18 DOB
  values in Chinese YYYY年M月D日 form, 28 bank account numbers with spaces or
  hyphens, 1 BSB with spaces/hyphen formatting); 143 malformed/garbage values
  were explicitly cleared (`correctedValue: ''`). Original `field_value`
  values are preserved in every case; no value was fabricated.
- Verified backups were written before the correction batches and before each
  audit apply (`pre-critical-review-*`, `pre-critical-audit-*`,
  `pre-critical-review2-*`, `pre-critical-audit2-*` under
  `/var/lib/ocrdocs-updater/backups/`).
- Final evidence: `/api/health?deep=1` -> `status: ok`, `data.status: ok`,
  `warnings: []`, `criticalFields: {valid: 2444, invalid: 0,
  protectedInvalid: 0, empty: 26199}`, `originalFiles.missing: 0`;
  `GET /api/critical-fields/review` -> `count: 0`.

## Review workflow

1. Open `http://ocr.local/` and click the amber status-bar button
   `145 critical values need review`.
2. The panel lists only `critical_field_audit.verdict='invalid'` rows via
   `GET /api/critical-fields/review`. For each row:
   - Use **Open document** to inspect the source document if you need context.
   - **Edit → Save**: store a corrected, format-valid value with
     `PATCH /api/fields/:id` (`correctedValue`). The original extracted value is
     preserved in `field_value`; only `corrected_value` is written.
   - **Clear**: store `correctedValue: ""` when the extracted value is garbage
     or not this person's value. This is recorded as a reviewer clear, not a
     fabricated value; the audit treats empty values as `empty`, not
     `invalid`.
   - Never invent a value you cannot verify from the source document.
3. Handled rows disappear locally from the panel in the current browser
   session. The database audit rows stay `invalid` until step 4, so a page
   refresh may show them again before the audit refresh; this is expected.
4. When the panel reports `0 remaining` (or you have finished a review batch),
   run the existing audit script with a mandatory verified backup:

   ```bash
   sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py \
     --db /home/flak3dd/ocrdocs/data/app.db \
     --backup /var/lib/ocrdocs-updater/backups/pre-critical-review-$(date -u +%Y%m%dT%H%M%SZ).db \
     --apply
   ```

   The script writes only `critical_field_audit` verdicts and validation
   warnings; it never edits extracted field values. The backup path is
   root-owned mode `0600` and is not overwritten.

5. Verify all-green health (force fresh data block):

   ```bash
   curl -s 'http://127.0.0.1:3000/api/health?deep=1' | python3 -c \
     'import sys,json; d=json.load(sys.stdin); print(json.dumps({"status":d.get("status"),"build_commit":d.get("build_commit"),"data_status":(d.get("data") or {}).get("status"),"warnings":(d.get("data") or {}).get("warnings"),"criticalFields":(d.get("data") or {}).get("criticalFields"),"originalFiles":(d.get("data") or {}).get("originalFiles")}, sort_keys=True))'
   ```

   Acceptance: `status == "ok"`, `data_status == "ok"`, `warnings == []`,
   `criticalFields.invalid == 0`, `protectedInvalid == 0`,
   `originalFiles.missing == 0`.

6. Also verify `GET /api/critical-fields/review` returns `count: 0` after the
   audit refresh (no row values printed).

## Browser E2E coverage

`tests/browser/criticalFieldsReview.test.mjs` drives the real review panel in
Chromium through the shared harness (`tests/browser/browserHarness.mjs`,
Playwright pinned to `1.62.1`). It uploads a synthetic document, marks a BSB
and a DOB row invalid directly in `critical_field_audit`, clicks
`2 critical values need review`, edits the BSB item to `083-004` and clears the
DOB item in the dialog, runs the real `scripts/audit_critical_fields.py
--apply --backup <tmp>`, asserts `/api/documents/count` reports
`criticalInvalid: 0`, and reloads to confirm the button disappears with zero
page errors. `npm run test:browser` runs the contract, the reviewer flow, and
this critical-fields E2E as explicit files (no glob) and is blocking in CI;
`CI=true` turns a missing Playwright/browser into a failure instead of a skip.
On the GX10 host, run it from a writable copy with
`OCRDOCS_PLAYWRIGHT_MODULE=/home/nick/joefortune/automation-engine/node_modules/playwright`,
`PLAYWRIGHT_BROWSERS_PATH=/home/nick/.cache/ms-playwright`, and
`OCRDOCS_TEST_TMPDIR=/tmp`.

## Rollback / safety

- If a correction is wrong, fix it in the UI (saving another correction) and
  rerun the audit script; do not edit the database by hand.
- Only restore the pre-review backup under an explicit maintenance window with
  operator approval; restoring it discards all writes made after the backup.
- Do not relax `critical_field_audit` rules or remove rows to clear the
  warning; only valid corrections or explicit clears are allowed.
