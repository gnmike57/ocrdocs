/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real browser coverage of the reviewer flow, driving Chromium through
 * Playwright against the real Express app, real SQLite and real multer —
 * upload a genuine native-text PDF with no name/DOB (so it lands in the
 * Unassigned queue rather than an identity group), open it, open the review
 * panel, correct a value, approve it, and confirm the change persisted
 * server-side and survives a page reload.
 *
 * This exists because "typechecks and builds" is not evidence that a UI
 * works. It skips (rather than fails) when Playwright or a browser is absent
 * outside CI, so the suite still runs on a machine without a browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildTextPdf,
  launchChromium,
  loadChromium,
  makeTempDir,
  removeTempDir,
  skipOrFail,
  startAppServer,
  SkipReasonError,
} from './browserHarness.mjs';

test('browser: reviewer can correct and approve a field, and it persists', async (t) => {
  const chromium = await loadChromium();
  if (!chromium) {
    skipOrFail(t, 'playwright is not installed; install it to run browser coverage');
    return;
  }

  const tempDir = makeTempDir('browser-review');
  let app;
  let browser;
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

    browser = await launchChromium(chromium);
    if (!browser) {
      skipOrFail(t, 'no usable Chromium available for Playwright');
      return;
    }

    const pdfPath = path.join(tempDir, 'review-flow.pdf');
    fs.writeFileSync(pdfPath, buildTextPdf(['BSB: 062-000', 'ABN: 51 824 753 556']));

    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('response', (r) => {
      // server.ts documents that /api/documents/:id/thumb 404s for documents
      // the worker never thumbnailed; the client falls back to /file. Ignore
      // only that expected 404, never other failed requests.
      const pathname = new URL(r.url()).pathname;
      if (r.status() === 404 && /^\/api\/documents\/[^/]+\/thumb$/.test(pathname)) return;
      if (r.status() >= 400) pageErrors.push(`${r.status()} ${r.url()}`);
    });

    await page.goto(app.baseUrl, { waitUntil: 'networkidle' });

    await page.locator('input[type="file"]').first().setInputFiles(pdfPath);
    await page.waitForTimeout(2500);

    // This document has no given_names/family_name/date_of_birth, so it has
    // nothing reliable to group by and lands in the Unassigned queue rather
    // than an identity. Dismiss the upload queue widget first so the only
    // remaining occurrence of the filename is the clickable Unassigned row.
    await page
      .locator('text=UPLOAD QUEUE')
      .first()
      .locator('xpath=ancestor::div[1]')
      .locator('button')
      .last()
      .click()
      .catch(() => {});
    await page.waitForTimeout(400);
    await page.locator('text=Unassigned Queue').first().isVisible();
    await page.locator('text=review-flow.pdf').last().click();
    await page.waitForTimeout(1200);

    assert.ok(
      await page.locator('text=062-000').first().isVisible(),
      'the extracted BSB should be rendered in the document detail page',
    );

    await page
      .locator('button', { hasText: /Review & Approve/i })
      .first()
      .click();
    await page.waitForTimeout(1000);

    const bsbRow = page
      .locator('div')
      .filter({ hasText: /^Bank State Branch \(BSB\)/ })
      .last();
    await bsbRow.locator('button', { hasText: 'Edit' }).first().click();
    const input = page.locator('input[placeholder*="Corrected value"]').first();
    await input.fill('083-004');
    await input.press('Enter');
    await page.waitForTimeout(1000);

    assert.ok(await page.locator('text=083-004').first().isVisible(), 'the correction should be rendered');
    assert.ok(
      await page.locator('text=/was: 062-000/').first().isVisible(),
      'the superseded extracted value should remain visible, not be destroyed',
    );

    await bsbRow
      .locator('button', { hasText: /^Approve$/ })
      .first()
      .click();
    await page.waitForTimeout(1000);
    assert.ok(
      await bsbRow
        .locator('button', { hasText: /^Approved$/ })
        .first()
        .isVisible(),
      'the row should show as approved',
    );

    // The UI claiming success is not evidence: check the server.
    const docs = await (await fetch(`${app.baseUrl}/api/documents`)).json();
    const detail = await (await fetch(`${app.baseUrl}/api/documents/${docs[0].id}`)).json();
    const extractionId = detail.extractions[detail.extractions.length - 1].id;
    const fields = (await (await fetch(`${app.baseUrl}/api/extractions/${extractionId}/fields`)).json()).fields;
    const bsb = fields.find((f) => f.field_name === 'Bank State Branch (BSB)');

    assert.equal(bsb.corrected_value, '083-004', 'correction must reach the database');
    assert.equal(bsb.approved, 1, 'approval must reach the database');
    assert.equal(bsb.field_value, '062-000', 'the original extracted value must survive');

    // And it must come back from the server after a reload, not from memory.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    await page.locator('text=review-flow.pdf').last().click();
    await page.waitForTimeout(1200);
    await page
      .locator('button', { hasText: /Review & Approve/i })
      .first()
      .click();
    await page.waitForTimeout(1000);
    assert.ok(await page.locator('text=083-004').first().isVisible(), 'the correction must survive a full page reload');

    assert.deepEqual(pageErrors, [], 'the page should load with no errors or failed requests');
  } finally {
    await browser?.close().catch(() => {});
    await app?.close().catch(() => {});
    removeTempDir(tempDir);
  }
});
