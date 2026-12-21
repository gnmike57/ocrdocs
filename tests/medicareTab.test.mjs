/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare tab rules (synthetic fixtures only):
 *   - ONLY rows carrying ALL of a Medicare number, DOB and usable full name are listed
 *     (incomplete rows are excluded from the list, export, detail route and summary);
 *   - rows with a correlated expiry are featured FIRST (soonest expiry first), rows
 *     without an expiry are LAST, under every chosen sort;
 *   - GET /api/medicare/random-valid picks a random VALID complete Medicare patient
 *     (checksum-verified, never an incomplete or checksum-failed row);
 *   - Tracked Afterpay Use picks unused valid records, persists marks, lists history
 *     and excludes marked records from future picks;
 *   - the MedicareView header exposes the "Tracked Afterpay Use" button and panel.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'medicare-tab-api');
fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
fs.mkdirSync(tempDir, { recursive: true });
const WORKER_TOKEN = 'medicare-tab-test-worker-token';

function baseRow(id, overrides = {}) {
  return {
    patient_id: id,
    full_name: `Test Patient ${id}`,
    name_display: `Test Patient ${id}`,
    name_status: 'ok',
    dob_iso: '1980-01-01',
    sex: 'F',
    medicare_number: `21234567${id.replace(/\D/g, '').padStart(2, '0')}`,
    medicare_valid: 1,
    medicare_len: 10,
    medicare_flags: 'ok',
    suburb: 'Fixtureville',
    state: 'VIC',
    postcode: '3000',
    expiry_best_date: '',
    expiry_best_precision: '',
    record_count: 1,
    completeness: 6,
    needs_review: 0,
    name_suspect: 0,
    source_files: 'synthetic-a.pdf;synthetic-b.pdf',
    ...overrides,
  };
}

// Complete rows p1,p2 (with expiry), p3,p4 (no expiry), p9 (complete, checksum failed).
// Incomplete rows p5 (no DOB), p6 (form-label name), p7 (no full name), p8 (no Medicare).
const fixtureRows = [
  baseRow('p1', {
    full_name: 'Test Alpha',
    name_display: 'Test Alpha',
    dob_iso: '1980-01-01',
    medicare_number: '2123456701',
    expiry_best_date: '2030-05-01',
    expiry_best_precision: 'day',
    address_full: '9 Example Road, Singleton NSW 2330',
    suburb: '',
    state: '',
    postcode: '',
  }),
  baseRow('p2', {
    full_name: 'Test Bravo',
    name_display: 'Test Bravo',
    dob_iso: '1975-02-02',
    medicare_number: '3123456702',
    expiry_best_date: '2026-11-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p3', { full_name: 'Test Charlie', name_display: 'Test Charlie', dob_iso: '1985-03-03' }),
  baseRow('p4', { full_name: 'Test Delta', name_display: 'Test Delta', dob_iso: '1990-04-04' }),
  baseRow('p9', {
    full_name: 'Test Echo',
    name_display: 'Test Echo',
    dob_iso: '1992-05-05',
    medicare_number: '6123456705',
    medicare_valid: 0,
  }),
  // Name-cleaning fixtures (upstream concatenated labels; see src/utils/medicareName.ts).
  baseRow('pA', {
    full_name: 'Pauline PATIENT Winstanley',
    name_display: 'Pauline PATIENT Winstanley',
    dob_iso: '1974-07-07',
    medicare_number: '8123456711',
    expiry_best_date: '2026-10-01',
    expiry_best_precision: 'day',
    referrer: 'ing',
    tests: 'ing',
  }),
  baseRow('pB', {
    full_name: 'Mr Ross PATIENT Howard',
    name_display: 'Mr Ross PATIENT Howard',
    dob_iso: '1945-06-21',
    medicare_number: '9123456712',
    expiry_best_date: '2026-12-01',
    expiry_best_precision: 'day',
    address_full: 'Medicare: 2020623901',
  }),
  baseRow('pC', {
    full_name: 'JAIDEN JEYNES Patient Address',
    name_display: 'JAIDEN JEYNES Patient Address',
    dob_iso: '2003-10-29',
    medicare_number: '8123456714',
  }),
  baseRow('p5', { dob_iso: '' }),
  baseRow('p6', { name_status: 'form_label', full_name: 'PATIENT DETAILS', name_display: '' }),
  baseRow('p7', { name_status: 'missing', full_name: '', name_display: '' }),
  baseRow('p8', { medicare_number: '' }),
  baseRow('pD', {
    full_name: 'Title Mr First Name Joel',
    name_display: 'Title Mr First Name Joel',
    dob_iso: '1995-03-06',
    medicare_number: '8123456715',
  }),
  baseRow('pE', {
    full_name: 'Mother Parent DOB',
    name_display: 'Mother Parent DOB',
    dob_iso: '2012-01-02',
    medicare_number: '8123456716',
  }),
  baseRow('pF', {
    full_name: 'Title Mrs First Name Leigh',
    name_display: 'Title Mrs First Name Leigh',
    dob_iso: '1959-05-30',
    medicare_number: '8123456717',
  }),
  // A lowercase prose sentence mis-read from the source document — not a name.
  baseRow('pG', {
    full_name: 'status if changes occurred following',
    name_display: 'status if changes occurred following',
    dob_iso: '1980-02-02',
    medicare_number: '8123456718',
  }),
  // Title-cased document heading — artifact tokens leave no real name.
  baseRow('pI', {
    full_name: 'Summary Printed',
    name_display: 'Summary Printed',
    dob_iso: '1981-03-03',
    medicare_number: '8123456719',
  }),
  // Valid names with trailing address/qualification artifacts are cleaned, not dropped.
  baseRow('pH', {
    full_name: 'Mrs Sarah Clements Po Box',
    name_display: 'Mrs Sarah Clements Po Box',
    dob_iso: '1977-04-04',
    medicare_number: '8123456720',
  }),
  baseRow('pJ', {
    full_name: 'Rose Beverley Unit',
    name_display: 'Rose Beverley Unit',
    dob_iso: '1978-05-05',
    medicare_number: '8123456721',
  }),
  baseRow('pK', {
    full_name: 'Fracp Hunter Neurology Mbbs',
    name_display: 'Fracp Hunter Neurology Mbbs',
    dob_iso: '1979-06-06',
    medicare_number: '8123456722',
  }),
];

const fixturePath = path.join(tempDir, 'medicare_index.json');
fs.writeFileSync(fixturePath, JSON.stringify(fixtureRows));
const COMPLETE_IDS = ['p1', 'p2', 'p3', 'p4', 'p9', 'pA', 'pB', 'pC', 'pH', 'pJ'];
const VALID_COMPLETE_IDS = new Set(['p1', 'p2', 'p3', 'p4', 'pA', 'pB', 'pC', 'pH', 'pJ']);
const EXCLUDED_IDS = ['p5', 'p6', 'p7', 'p8', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK'];

async function loadServer() {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = path.join(tempDir, 'app.db');
  process.env.STORAGE_ROOT = path.join(tempDir, 'storage');
  process.env.DGX_WORKER_TOKEN = WORKER_TOKEN;
  process.env.OCRDOCS_REAR_LICENCES_DIR = path.join(tempDir, 'rear_licences');
  process.env.MEDICARE_INDEX_PATH = fixturePath;
  const outfile = path.join(tempDir, 'server.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server.ts')],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
  });
  return import(pathToFileURL(outfile).href);
}

async function renderMedicareView() {
  const entry = path.join(tempDir, 'medicare-entry.tsx');
  fs.writeFileSync(
    entry,
    [
      "import React from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { MedicareView } from ${JSON.stringify(path.join(project, 'src', 'components', 'MedicareView.tsx'))};`,
      'export function render() { return renderToStaticMarkup(React.createElement(MedicareView)); }',
    ].join('\n'),
  );
  const outfile = path.join(tempDir, 'medicare-entry.mjs');
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
  });
  const mod = await import(pathToFileURL(outfile).href);
  return mod.render();
}

test('Medicare tab: complete rows only, expiry featured first, Tracked Afterpay Use', async (t) => {
  let server;
  let serverModule;
  let baseUrl;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    serverModule?.closeDb?.();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows file lock */
    }
  });
  serverModule = await loadServer();
  server = http.createServer(serverModule.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const getJson = async (url) => {
    const res = await fetch(baseUrl + url);
    return { status: res.status, body: await res.json() };
  };

  await t.test('list contains ONLY complete rows, with expiry featured first and no-expiry last', async () => {
    const res = await getJson('/api/medicare/patients?limit=100');
    assert.equal(res.status, 200);
    const { rows, total, sort } = res.body;
    assert.equal(total, 10, 'only the ten complete rows with a real full name are listed');
    assert.equal(sort, 'expiry_best_date', 'default sort is expiry date (featured first)');
    // Expiry group soonest first: pA (Oct 2026), p2 (Nov 2026), pB (Dec 2026), p1 (May 2030);
    // then no-expiry rows by patient_id: p3, p4, p9, pC, pH, pJ.
    assert.deepEqual(rows.map((r) => r.patient_id), ['pA', 'p2', 'pB', 'p1', 'p3', 'p4', 'p9', 'pC', 'pH', 'pJ']);
    for (const row of rows) {
      assert.ok(row.medicare_number.trim(), 'every listed row has a Medicare number');
      assert.ok(row.dob_iso.trim(), 'every listed row has a DOB');
      assert.ok(row.full_name.trim(), 'every listed row has a full name');
      assert.equal(row.name_status, 'ok');
      assert.ok(!EXCLUDED_IDS.includes(row.patient_id));
      // No row on the tab may expose form-label artifacts in its displayed name.
      assert.doesNotMatch(row.full_name, /\b(patient|title|first name|mother|parent|dob|address|po|box|unit|summary|printed|fracp|mbbs)\b/i);
    }
    assert.deepEqual(
      rows.map((r) => r.expiry_featured),
      [true, true, true, true, false, false, false, false, false, false],
      'expiry rows are featured first, no-expiry rows last',
    );
    // Soonest expiry first within the featured group.
    assert.equal(rows[0].expiry_best_date, '2026-10-01');
    assert.equal(rows[1].expiry_best_date, '2026-11-01');
    assert.equal(rows[2].expiry_best_date, '2026-12-01');
    assert.equal(rows[3].expiry_best_date, '2030-05-01');

    // Cleaned names: artifact tokens stripped, ALL-CAPS title-cased, honorific kept.
    const byRow = Object.fromEntries(rows.map((r) => [r.patient_id, r]));
    assert.equal(byRow.pA.full_name, 'Pauline Winstanley');
    assert.equal(byRow.pA.name_display, 'Pauline Winstanley');
    assert.equal(byRow.pB.full_name, 'Mr Ross Howard');
    assert.equal(byRow.pB.title, 'Mr');
    assert.equal(byRow.pB.given_name, 'Ross');
    assert.equal(byRow.pB.surname, 'Howard');
    assert.equal(byRow.pC.full_name, 'Jaiden Jeynes');
    assert.equal(byRow.pC.given_name, 'Jaiden');
    assert.equal(byRow.pC.surname, 'Jeynes');
    // Trailing address/qualification artifacts stripped, clean full names retained.
    assert.equal(byRow.pH.full_name, 'Mrs Sarah Clements');
    assert.equal(byRow.pJ.full_name, 'Rose Beverley');
    assert.ok(!byRow.pH.full_name.includes('Po Box'));
    assert.ok(!byRow.pJ.full_name.includes('Unit'));

    // Free-text field cleanup and address location backfill.
    assert.equal(byRow.p1.state, 'NSW');
    assert.equal(byRow.p1.postcode, '2330');
    assert.equal(byRow.p1.suburb, 'Singleton');
    assert.equal(byRow.p1.address_full, '9 Example Road, Singleton NSW 2330');
    assert.equal(byRow.pA.referrer, '');
    assert.equal(byRow.pA.tests, '');
    assert.equal(byRow.pB.address_full, '');
  });

  await t.test('expiry grouping holds under every sort direction and filters', async () => {
    const byId = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=asc');
    assert.deepEqual(byId.body.rows.map((r) => r.patient_id), ['p1', 'p2', 'pA', 'pB', 'p3', 'p4', 'p9', 'pC', 'pH', 'pJ']);
    const desc = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=desc');
    assert.deepEqual(desc.body.rows.map((r) => r.patient_id), ['pB', 'pA', 'p2', 'p1', 'pJ', 'pH', 'pC', 'p9', 'p4', 'p3']);
    const withExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=with');
    assert.equal(withExpiry.body.total, 4);
    assert.ok(withExpiry.body.rows.every((r) => r.expiry_featured === true));
    const withoutExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=without');
    assert.equal(withoutExpiry.body.total, 6);
    assert.ok(withoutExpiry.body.rows.every((r) => r.expiry_featured === false));
    // A filter that conflicts with completeness returns zero rather than leaking a row.
    const absent = await getJson('/api/medicare/patients?limit=100&medicare_state=absent');
    assert.equal(absent.body.total, 0);
  });

  await t.test('summary reports complete-row counts and excluded incomplete rows', async () => {
    const res = await getJson('/api/medicare/summary');
    assert.equal(res.status, 200);
    const s = res.body;
    assert.equal(s.patients, 20);
    assert.equal(s.completePatients, 10);
    assert.equal(s.completeWithExpiry, 4);
    assert.equal(s.completeWithoutExpiry, 6);
    assert.equal(s.completeVerified, 9);
    assert.equal(s.excludedIncomplete, 10);
  });

  await t.test('detail route refuses incomplete rows; random-valid returns only valid complete rows', async () => {
    for (const excluded of ['p5', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK']) {
      const missing = await getJson(`/api/medicare/patients/${excluded}`);
      assert.equal(missing.status, 404, `${excluded} must not be accessible by id`);
    }
    const complete = await getJson('/api/medicare/patients/p1');
    assert.equal(complete.status, 200);
    assert.equal(complete.body.patient_id, 'p1');
    assert.deepEqual(complete.body.sources, ['synthetic-a.pdf', 'synthetic-b.pdf']);
    const cleaned = await getJson('/api/medicare/patients/pA');
    assert.equal(cleaned.status, 200);
    assert.equal(cleaned.body.full_name, 'Pauline Winstanley');

    for (let i = 0; i < 8; i += 1) {
      const r = await getJson('/api/medicare/random-valid');
      assert.equal(r.status, 200);
      assert.ok(VALID_COMPLETE_IDS.has(r.body.patient_id), 'random pick must be complete + checksum verified');
      assert.equal(r.body.medicare_valid, 1);
      assert.equal(r.body.name_status, 'ok');
      assert.ok(r.body.medicare_number && r.body.dob_iso && r.body.full_name);
    }
  });

  await t.test('CSV export contains only complete rows, expiry-featured first', async () => {
    const res = await fetch(`${baseUrl}/api/medicare/export.csv`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    const ids = lines.slice(1).map((line) => line.split(',')[0].replace(/^"|"$/g, ''));
    assert.deepEqual(ids, ['pA', 'p2', 'pB', 'p1', 'p3', 'p4', 'p9', 'pC', 'pH', 'pJ']);
    for (const excluded of EXCLUDED_IDS) {
      assert.ok(!text.includes(excluded), `excluded row ${excluded} must not be exported`);
    }
    assert.match(text, /Pauline Winstanley/);
    assert.doesNotMatch(text, /PATIENT|Title Mr First Name|Mother Parent|Summary Printed|Fracp/);
  });

  await t.test('MedicareView renders the Tracked Afterpay Use button and panel', async () => {
    const html = await renderMedicareView();
    assert.match(html, /Tracked Afterpay Use/);
    assert.match(html, /data-testid="medicare-afterpay-use"/);
    assert.match(html, /data-testid="tracked-afterpay-use"/);
    assert.match(html, /Mark as used for Afterpay/);
    assert.doesNotMatch(html, /Choose random valid Medicare/);
    assert.doesNotMatch(html, /data-testid="medicare-random-valid"/);
    assert.match(html, /all of a Medicare number, a DOB and a real full name/i);
  });

  await t.test('Tracked Afterpay Use: pick, mark, history, filters, exhaustion and undo', async () => {
    const postMark = (patientId) =>
      fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patientId }),
      });

    const initial = await getJson('/api/medicare/afterpay/used');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.used, 0);
    assert.equal(initial.body.available, 4, 'only checksum-verified complete records with a valid expiry are eligible');
    assert.deepEqual(initial.body.records, []);

    const pick = await getJson('/api/medicare/afterpay/next');
    assert.equal(pick.status, 200);
    assert.ok(VALID_COMPLETE_IDS.has(pick.body.patient_id));
    assert.ok(pick.body.expiry_best_date, 'picked record always carries a valid expiry');
    assert.equal(pick.body.afterpay_used, false);
    assert.ok(pick.body.medicare_number && pick.body.dob_iso && pick.body.full_name);
    const firstId = pick.body.patient_id;

    const markRes = await postMark(firstId);
    assert.equal(markRes.status, 200);
    const mark = await markRes.json();
    assert.equal(mark.alreadyUsed, false);
    assert.equal(mark.record.patient_id, firstId);
    assert.equal(mark.record.medicare_number, pick.body.medicare_number);
    assert.equal(mark.record.full_name, pick.body.full_name);
    assert.equal(mark.record.dob_iso, pick.body.dob_iso);
    assert.ok(mark.record.used_at, 'mark stores a used_at timestamp');
    // Idempotent second click keeps the first timestamp.
    const markAgain = await (await postMark(firstId)).json();
    assert.equal(markAgain.alreadyUsed, true);
    assert.equal(markAgain.record.used_at, mark.record.used_at);

    const detail = await getJson(`/api/medicare/patients/${firstId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.afterpay_used, true);
    assert.equal(detail.body.afterpay_used_at, mark.record.used_at);

    const usedList = await getJson('/api/medicare/patients?limit=100&afterpay_state=used');
    assert.deepEqual(usedList.body.rows.map((r) => r.patient_id), [firstId]);
    const unusedList = await getJson('/api/medicare/patients?limit=100&afterpay_state=unused');
    assert.equal(unusedList.body.total, 9);
    assert.ok(!unusedList.body.rows.some((r) => r.patient_id === firstId));

    const summaryOne = await getJson('/api/medicare/summary');
    assert.equal(summaryOne.body.afterpayUsed, 1);
    assert.equal(summaryOne.body.afterpayAvailable, 3);

    const usedOne = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedOne.body.used, 1);
    assert.equal(usedOne.body.available, 3);
    assert.equal(usedOne.body.records[0].patient_id, firstId);
    assert.equal(usedOne.body.records[0].full_name, pick.body.full_name);
    assert.equal(usedOne.body.records[0].medicare_number, pick.body.medicare_number);

    // Validation: missing patientId -> 400, unknown/incomplete patient -> 404.
    const missingBody = await fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingBody.status, 400);
    const incomplete = await postMark('p5');
    assert.equal(incomplete.status, 404);
    const noExpiry = await postMark('p3');
    assert.equal(noExpiry.status, 404, 'a record without a valid expiry is not eligible');

    // Mark every remaining eligible record (valid complete + valid expiry); picks never repeat.
    const seen = new Set([firstId]);
    for (let i = 0; i < 3; i += 1) {
      const next = await getJson('/api/medicare/afterpay/next');
      assert.equal(next.status, 200);
      assert.ok(VALID_COMPLETE_IDS.has(next.body.patient_id), 'next must be checksum-verified complete');
      assert.ok(next.body.expiry_best_date, 'next must carry a valid expiry');
      assert.ok(!seen.has(next.body.patient_id), 'next must never repeat a marked record');
      assert.equal(next.body.afterpay_used, false);
      seen.add(next.body.patient_id);
      const marked = await postMark(next.body.patient_id);
      assert.equal(marked.status, 200);
    }
    assert.equal(seen.size, 4);
    const exhausted = await getJson('/api/medicare/afterpay/next');
    assert.equal(exhausted.status, 404, 'no unused eligible record remains after all are marked');
    const summaryAll = await getJson('/api/medicare/summary');
    assert.equal(summaryAll.body.afterpayUsed, 4);
    assert.equal(summaryAll.body.afterpayAvailable, 0);
    const usedAll = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedAll.body.used, 4);
    assert.equal(usedAll.body.available, 0);
    assert.equal(usedAll.body.records.length, 4);

    // Undo releases the record and it becomes pickable again.
    const undoRes = await fetch(`${baseUrl}/api/medicare/afterpay/mark/${firstId}`, { method: 'DELETE' });
    assert.equal(undoRes.status, 200);
    assert.equal((await undoRes.json()).removed, true);
    const summaryUndo = await getJson('/api/medicare/summary');
    assert.equal(summaryUndo.body.afterpayUsed, 3);
    assert.equal(summaryUndo.body.afterpayAvailable, 1);
    const nextAfterUndo = await getJson('/api/medicare/afterpay/next');
    assert.equal(nextAfterUndo.status, 200);
    assert.equal(nextAfterUndo.body.patient_id, firstId);
  });
});
