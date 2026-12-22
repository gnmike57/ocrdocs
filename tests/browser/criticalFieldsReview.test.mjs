/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-browser E2E for the critical-fields review panel (synthetic data only):
 *   1. upload a synthetic text document via the API and mark two critical
 *      fields invalid directly in critical_field_audit (BSB + DOB);
 *   2. load the real UI: the "2 critical values need review" button appears;
 *   3. edit the BSB item to a valid value (083-004) via the panel, assert the
 *      database stored corrected_value and preserved field_value;
 *   4. clear the DOB item via the panel (correctedValue: '');
 *   5. run the real scripts/audit_critical_fields.py --apply --backup, assert
 *      /api/documents/count criticalInvalid === 0;
 *   6. reload: the review button is gone and there were zero page errors or
 *      failed requests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import {
  launchChromium,
  loadChromium,
  makeTempDir,
  projectRoot,
  removeTempDir,
  skipOrFail,
  startAppServer,
  SkipReasonError,
} from './browserHarness.mjs';

async function uploadText(baseUrl, text, filename = 'synthetic-review.txt') {
  const boundary = '----criticalReviewBrowserBoundary';
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    text +
    `\r\n--${boundary}--\r\n`;
  const res = await fetch(`${baseUrl}/api/documents`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  return { status: res.status, json: await res.json() };
}

function runAuditApply(dbPath, backupPath) {
  const script = path.join(projectRoot, 'scripts', 'audit_critical_fields.py');
  const candidates = [process.env.PYTHON || 'python', 'python3'].filter(Boolean);
  let last = null;
  for (const python of candidates) {
    const run = spawnSync(python, [script, '--db', dbPath, '--apply', '--backup', backupPath], {
      encoding: 'utf8',
      timeout: 120000,
    });
    last = run;
    if (!run.error) return run;
  }
  return last;
}

test('browser: critical-fields panel edit + clear drives audit to zero invalid', async (t) => {
  const chromium = await loadChromium();
  if (!chromium) {
    skipOrFail(t, 'playwright is not installed; install it to run browser coverage');
    return;
  }

  const tempDir = makeTempDir('browser-critical-review');
  let app;
  let browser;
  let db;
  try {
    try {
      app = await startAppServer({ tempDir });
    } catch (err) {
      if (err instanceof SkipReasonError) {
        skipOrFail(t, err.message);
        return;
      }
      throw err;
    }

    const upload = await uploadText(
      app.baseUrl,
      'Family Name: SYNTHETIC\nGiven Names: TESTER\nDate of Birth: 01/01/1990\nBSB: 062-000\nAccount Number: 123456789\n',
    );
    assert.equal(upload.status, 201, 'synthetic upload must succeed');
    const extractionId = upload.json.extraction.id;
    const fieldsRes = await fetch(`${app.baseUrl}/api/extractions/${extractionId}/fields`);
    assert.equal(fieldsRes.status, 200);
    const fields = (await fieldsRes.json()).fields;
    const bsb = fields.find((f) => f.field_name === 'Bank State Branch (BSB)');
    const dob = fields.find((f) => f.field_name === 'Date of Birth (DOB)');
    assert.ok(bsb?.id, 'synthetic upload must produce a BSB field row');
    assert.ok(dob?.id, 'synthetic upload must produce a DOB field row');
    assert.equal(bsb.field_value, '062-000');
    assert.equal(dob.field_value, '01/01/1990');

    db = new Database(app.dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS critical_field_audit (
        field_id TEXT PRIMARY KEY,
        field_name TEXT NOT NULL,
        verdict TEXT NOT NULL,
        reason TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );
    `);
    const insertAudit = db.prepare(
      'INSERT OR REPLACE INTO critical_field_audit(field_id, field_name, verdict, reason, checked_at) VALUES (?,?,?,?,?)',
    );
    insertAudit.run(bsb.id, 'Bank State Branch (BSB)', 'invalid', 'bsb_shape', '2026-12-22T00:00:00Z');
    insertAudit.run(dob.id, 'Date of Birth (DOB)', 'invalid', 'dob_shape', '2026-12-22T00:00:00Z');
    db.close();
    db = null;

    browser = await launchChromium(chromium);
    if (!browser) {
      skipOrFail(t, 'no usable Chromium available for Playwright');
      return;
    }

    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('response', (r) => {
      if (r.status() >= 400) pageErrors.push(`${r.status()} ${r.url()}`);
    });

    await page.goto(app.baseUrl, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });

    const reviewButton = page.locator('button', { hasText: /2 critical values need review/ });
    await reviewButton.waitFor({ state: 'visible', timeout: 15000 });
    await reviewButton.click();

    const dialog = page.locator('[role="dialog"][aria-label="Critical fields review"]');
    await dialog.waitFor({ state: 'visible', timeout: 10000 });
    await dialog.locator('text=2 remaining / 2 invalid').waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(await dialog.locator('text=Bank State Branch (BSB)').first().isVisible());
    assert.ok(await dialog.locator('text=bsb_shape').first().isVisible());
    assert.ok(await dialog.locator('text=Date of Birth (DOB)').first().isVisible());
    assert.ok(await dialog.locator('text=dob_shape').first().isVisible());

    // Edit the BSB item to a valid value.
    const bsbCard = dialog.locator('div.rounded-lg').filter({ hasText: 'bsb_shape' }).first();
    await bsbCard.locator('button', { hasText: 'Edit' }).first().click();
    const input = bsbCard.locator('input[placeholder="Corrected value"]');
    await input.fill('083-004');
    await input.press('Enter');
    await dialog.locator('text=1 remaining / 2 invalid').waitFor({ state: 'visible', timeout: 10000 });

    db = new Database(app.dbPath);
    const bsbStored = db.prepare('SELECT field_value, corrected_value FROM fields WHERE id = ?').get(bsb.id);
    assert.equal(bsbStored.corrected_value, '083-004', 'panel edit must persist corrected_value');
    assert.equal(bsbStored.field_value, '062-000', 'original field_value must be preserved');

    // Clear the DOB item (garbage / not this person's value).
    const dobCard = dialog.locator('div.rounded-lg').filter({ hasText: 'dob_shape' }).first();
    await dobCard.locator('button', { hasText: 'Clear' }).first().click();
    await dialog.locator('text=0 remaining / 2 invalid').waitFor({ state: 'visible', timeout: 10000 });
    const dobStored = db.prepare('SELECT field_value, corrected_value FROM fields WHERE id = ?').get(dob.id);
    assert.equal(dobStored.corrected_value, '', 'panel clear must persist empty corrected_value');
    assert.equal(dobStored.field_value, '01/01/1990', 'original DOB field_value must be preserved');
    db.close();
    db = null;

    // Run the real audit refresh with a verified backup.
    const backupPath = path.join(tempDir, 'audit-backup.db');
    const audit = runAuditApply(app.dbPath, backupPath);
    assert.equal(audit?.status, 0, `audit apply failed: ${audit?.error?.message || ''} ${audit?.stdout || ''} ${audit?.stderr || ''}`);
    assert.ok(fs.existsSync(backupPath), 'audit --apply must write the backup');

    const count = await (await fetch(`${app.baseUrl}/api/documents/count`)).json();
    assert.equal(count.criticalInvalid, 0, 'audit refresh must clear criticalInvalid');

    // Reload: the review button is gone.
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('text=/\\d+ DOCUMENTS/').first().waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(
      await page.locator('button', { hasText: /critical values need review/ }).count(),
      0,
      'review button must disappear once criticalInvalid is 0',
    );
    assert.deepEqual(pageErrors, [], 'the page should load with no errors or failed requests');
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors during teardown.
    }
    await browser?.close().catch(() => {});
    await app?.close().catch(() => {});
    removeTempDir(tempDir);
  }
});
