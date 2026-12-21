/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare tab rules (synthetic fixtures only):
 *   - ONLY rows carrying ALL of a Medicare number, DOB, usable full name AND a
 *     valid, unexpired in-window expiry are listed (no-expiry rows are hidden
 *     everywhere; expired rows are deleted from SQLite and never imported);
 *   - listed rows are ordered soonest expiry first under every chosen sort;
 *   - GET /api/medicare/random-valid picks a random VALID listed Medicare patient
 *     (checksum-verified, never an incomplete/checksum-failed/no-expiry row);
 *   - POST /api/medicare/afterpay/request is the one-click generator: picks an
 *     unused valid listed record, marks it used for Afterpay and returns details;
 *   - GET /api/medicare/afterpay/next + POST mark + DELETE mark remain for
 *     compatibility (pick, idempotent mark, history, undo);
 *   - the MedicareView header exposes the single remaining stat and the
 *     "Request Afterpay ID" generator button above the remaining table.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import Database from 'better-sqlite3';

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

// Complete + checksum-valid + future expiry (listed and Afterpay-eligible):
// p1,p2,p3,p4,pA,pB,pC,pH,pJ. Complete but checksum-failed + future expiry (listed only): p9.
// Complete + valid but NO expiry (hidden everywhere, retained in DB): pN.
// Complete + valid but EXPIRED (skipped on import / deleted by purge): pX.
// Incomplete / unusable-name rows with future expiry (excluded from every reader):
// p5,p6,p7,p8,pD,pE,pF,pG,pI,pK.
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
    expiry_best_date: '2027-11-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p3', {
    full_name: 'Test Charlie',
    name_display: 'Test Charlie',
    dob_iso: '1985-03-03',
    medicare_number: '4123456703',
    expiry_best_date: '2027-08-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p4', {
    full_name: 'Test Delta',
    name_display: 'Test Delta',
    dob_iso: '1990-04-04',
    medicare_number: '5123456704',
    expiry_best_date: '2027-09-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p9', {
    full_name: 'Test Echo',
    name_display: 'Test Echo',
    dob_iso: '1992-05-05',
    medicare_number: '6123456705',
    medicare_valid: 0,
    expiry_best_date: '2028-01-01',
    expiry_best_precision: 'day',
  }),
  // Name-cleaning fixtures (upstream concatenated labels; see src/utils/medicareName.ts).
  baseRow('pA', {
    full_name: 'Pauline PATIENT Winstanley',
    name_display: 'Pauline PATIENT Winstanley',
    dob_iso: '1974-07-07',
    medicare_number: '8123456711',
    expiry_best_date: '2027-10-01',
    expiry_best_precision: 'day',
    referrer: 'ing',
    tests: 'ing',
  }),
  baseRow('pB', {
    full_name: 'Mr Ross PATIENT Howard',
    name_display: 'Mr Ross PATIENT Howard',
    dob_iso: '1945-06-21',
    medicare_number: '9123456712',
    expiry_best_date: '2028-12-01',
    expiry_best_precision: 'day',
    address_full: 'Medicare: 2020623901',
  }),
  baseRow('pC', {
    full_name: 'JAIDEN JEYNES Patient Address',
    name_display: 'JAIDEN JEYNES Patient Address',
    dob_iso: '2003-10-29',
    medicare_number: '8123456714',
    expiry_best_date: '2027-12-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p5', { dob_iso: '', expiry_best_date: '2028-06-01', expiry_best_precision: 'day' }),
  baseRow('p6', {
    name_status: 'form_label',
    full_name: 'PATIENT DETAILS',
    name_display: '',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p7', {
    name_status: 'missing',
    full_name: '',
    name_display: '',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  baseRow('p8', { medicare_number: '', expiry_best_date: '2028-06-01', expiry_best_precision: 'day' }),
  baseRow('pD', {
    full_name: 'Title Mr First Name Joel',
    name_display: 'Title Mr First Name Joel',
    dob_iso: '1995-03-06',
    medicare_number: '8123456715',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  baseRow('pE', {
    full_name: 'Mother Parent DOB',
    name_display: 'Mother Parent DOB',
    dob_iso: '2012-01-02',
    medicare_number: '8123456716',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  baseRow('pF', {
    full_name: 'Title Mrs First Name Leigh',
    name_display: 'Title Mrs First Name Leigh',
    dob_iso: '1959-05-30',
    medicare_number: '8123456717',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // A lowercase prose sentence mis-read from the source document — not a name.
  baseRow('pG', {
    full_name: 'status if changes occurred following',
    name_display: 'status if changes occurred following',
    dob_iso: '1980-02-02',
    medicare_number: '8123456718',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Title-cased document heading — artifact tokens leave no real name.
  baseRow('pI', {
    full_name: 'Summary Printed',
    name_display: 'Summary Printed',
    dob_iso: '1981-03-03',
    medicare_number: '8123456719',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Valid names with trailing address/qualification artifacts are cleaned, not dropped.
  baseRow('pH', {
    full_name: 'Mrs Sarah Clements Po Box',
    name_display: 'Mrs Sarah Clements Po Box',
    dob_iso: '1977-04-04',
    medicare_number: '8123456720',
    expiry_best_date: '2028-02-01',
    expiry_best_precision: 'day',
  }),
  baseRow('pJ', {
    full_name: 'Rose Beverley Unit',
    name_display: 'Rose Beverley Unit',
    dob_iso: '1978-05-05',
    medicare_number: '8123456721',
    expiry_best_date: '2028-03-01',
    expiry_best_precision: 'day',
  }),
  baseRow('pK', {
    full_name: 'Fracp Hunter Neurology Mbbs',
    name_display: 'Fracp Hunter Neurology Mbbs',
    dob_iso: '1979-06-06',
    medicare_number: '8123456722',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Complete + checksum-valid but no expiry: hidden from every visible reader.
  baseRow('pN', {
    full_name: 'Test November',
    name_display: 'Test November',
    dob_iso: '1982-11-11',
    medicare_number: '8123456723',
    expiry_best_date: '',
  }),
  // Complete + checksum-valid but expiry month already passed (09/2026 < current month).
  baseRow('pX', {
    full_name: 'Test Xray',
    name_display: 'Test Xray',
    dob_iso: '1983-12-12',
    medicare_number: '8123456724',
    expiry_best_date: '2026-09-01',
    expiry_best_precision: 'day',
  }),
];

const fixturePath = path.join(tempDir, 'medicare_index.json');
fs.writeFileSync(fixturePath, JSON.stringify(fixtureRows));
const LISTED_IDS = ['p3', 'p4', 'pA', 'p2', 'pC', 'p9', 'pH', 'pJ', 'pB', 'p1'];
const VALID_COMPLETE_IDS = new Set(['p1', 'p2', 'p3', 'p4', 'pA', 'pB', 'pC', 'pH', 'pJ']);
const EXCLUDED_IDS = ['p5', 'p6', 'p7', 'p8', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK', 'pN', 'pX'];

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

async function loadMedicareViewModule() {
  const entry = path.join(tempDir, 'medicare-entry.tsx');
  fs.writeFileSync(
    entry,
    [
      "import React from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { MedicareView, AfterpayDetailAction } from ${JSON.stringify(path.join(project, 'src', 'components', 'MedicareView.tsx'))};`,
      'export function render() { return renderToStaticMarkup(React.createElement(MedicareView)); }',
      'export function renderAction(props) { return renderToStaticMarkup(React.createElement(AfterpayDetailAction, props)); }',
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
  return import(pathToFileURL(outfile).href);
}

async function renderMedicareView() {
  return (await loadMedicareViewModule()).render();
}

test('Medicare tab: expiry-only listed population, Afterpay ID generator and tracked marks', async (t) => {
  let server;
  let serverModule;
  let baseUrl;
  const openDb = () => {
    const raw = new Database(path.join(tempDir, 'app.db'));
    raw.pragma('busy_timeout = 5000');
    return raw;
  };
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

  await t.test('list contains ONLY complete rows with valid unexpired expiry, soonest first', async () => {
    const res = await getJson('/api/medicare/patients?limit=100');
    assert.equal(res.status, 200);
    const { rows, total, sort } = res.body;
    assert.equal(total, 10, 'only complete rows with a valid unexpired expiry are listed');
    assert.equal(sort, 'expiry_best_date', 'default sort is expiry date (soonest first)');
    assert.deepEqual(rows.map((r) => r.patient_id), LISTED_IDS);
    for (const row of rows) {
      assert.ok(row.medicare_number.trim(), 'every listed row has a Medicare number');
      assert.ok(row.dob_iso.trim(), 'every listed row has a DOB');
      assert.ok(row.full_name.trim(), 'every listed row has a full name');
      assert.equal(row.name_status, 'ok');
      assert.ok(row.expiry_best_date, 'every listed row carries a valid expiry');
      assert.ok(!EXCLUDED_IDS.includes(row.patient_id));
      // No row on the tab may expose form-label artifacts in its displayed name.
      assert.doesNotMatch(row.full_name, /\b(patient|title|first name|mother|parent|dob|address|po|box|unit|summary|printed|fracp|mbbs)\b/i);
    }
    assert.deepEqual(
      rows.map((r) => r.expiry_featured),
      Array(10).fill(true),
      'listed rows are all expiry-featured',
    );
    assert.deepEqual(
      rows.map((r) => r.expiry_best_date),
      [
        '2027-08-01',
        '2027-09-01',
        '2027-10-01',
        '2027-11-01',
        '2027-12-01',
        '2028-01-01',
        '2028-02-01',
        '2028-03-01',
        '2028-12-01',
        '2030-05-01',
      ],
    );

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

  await t.test('expiry filters and sort directions, and no-expiry/expired filters match nothing', async () => {
    const byId = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=asc');
    assert.deepEqual(byId.body.rows.map((r) => r.patient_id), ['p1', 'p2', 'p3', 'p4', 'p9', 'pA', 'pB', 'pC', 'pH', 'pJ']);
    const desc = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=desc');
    assert.deepEqual(desc.body.rows.map((r) => r.patient_id), ['pJ', 'pH', 'pC', 'pB', 'pA', 'p9', 'p4', 'p3', 'p2', 'p1']);
    const withExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=with');
    assert.equal(withExpiry.body.total, 10);
    assert.ok(withExpiry.body.rows.every((r) => r.expiry_featured === true));
    const withoutExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=without');
    assert.equal(withoutExpiry.body.total, 0, 'no-expiry rows are hidden, never listed');
    const expired = await getJson('/api/medicare/patients?limit=100&expiry_state=expired');
    assert.equal(expired.body.total, 0, 'expired rows are deleted, never listed');
    // A filter that conflicts with completeness returns zero rather than leaking a row.
    const absent = await getJson('/api/medicare/patients?limit=100&medicare_state=absent');
    assert.equal(absent.body.total, 0);
  });

  await t.test('summary reports complete-row counts, no-expiry hidden and expired purge', async () => {
    const res = await getJson('/api/medicare/summary');
    assert.equal(res.status, 200);
    const s = res.body;
    assert.equal(s.patients, 21, 'the expired pX row was never persisted; pN and incomplete rows remain');
    assert.equal(s.completePatients, 11, 'complete rows include the no-expiry row pN');
    assert.equal(s.completeWithExpiry, 10);
    assert.equal(s.completeWithoutExpiry, 1);
    assert.equal(s.completeVerified, 10, 'p9 checksum failed, pN is valid but hidden');
    assert.equal(s.excludedIncomplete, 10);
    assert.equal(s.withExpiry, 20);
    assert.equal(s.expired, 0);
    assert.equal(s.completeExpired, 0);
    assert.equal(s.afterpayUsed, 0);
    assert.equal(s.afterpayAvailable, 9, 'only listed checksum-verified records with expiry are eligible');

    // Simulate an expired record that already existed in SQLite (from an older rule)
    // plus its source row and stale Afterpay mark; now an API read must purge all three.
    const raw = openDb();
    try {
      raw
        .prepare(
          `INSERT INTO medicare_patients (
             patient_id, full_name, name_display, name_status, dob_iso,
             medicare_number, medicare_valid, expiry_best_date, has_expiry, completeness
           ) VALUES ('pOld', 'Test Old', 'Test Old', 'ok', '1950-01-01',
             '8123456725', 1, '2026-09-01', 1, 6)`,
        )
        .run();
      raw
        .prepare("INSERT INTO medicare_patient_sources (patient_id, source_file) VALUES ('pOld', 'old.pdf')")
        .run();
      raw
        .prepare(
          `INSERT INTO medicare_afterpay_use
            (patient_id, medicare_number, full_name, dob_iso, expiry_best_date, used_at)
           VALUES ('pOld', '8123456725', 'Test Old', '1950-01-01', '2026-09-01', '2026-09-02T00:00:00.000Z')`,
        )
        .run();
      // Simulate the metadata count captured while pOld was still unexpired and
      // counted in the import: the runtime purge must bring row_count back in line.
      raw
        .prepare('UPDATE medicare_index_meta SET row_count = (SELECT COUNT(*) FROM medicare_patients) WHERE id = 1')
        .run();
    } finally {
      raw.close();
    }
    const purged = await getJson('/api/medicare/summary');
    assert.equal(purged.body.patients, 21, 'the pre-existing expired patient row was deleted');
    assert.equal(purged.body.expired, 0);
    assert.equal(purged.body.afterpayUsed, 0, 'the expired Afterpay mark was cleaned with the record');

    const check = openDb();
    try {
      const count = (sql, arg) => check.prepare(sql).get(arg).n;
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pOld'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patient_sources WHERE patient_id = ?', 'pOld'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_afterpay_use WHERE patient_id = ?', 'pOld'), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pN'), 1, 'no-expiry row is hidden, not deleted');
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pX'), 0, 'expired fixture row was never imported');
      const meta = check.prepare('SELECT row_count FROM medicare_index_meta WHERE id = 1').get();
      assert.equal(meta.row_count, 21, 'runtime purge keeps medicare_index_meta.row_count in sync');
    } finally {
      check.close();
    }

    const health = await getJson('/api/health?deep=1');
    assert.equal(health.status, 200);
    assert.equal(health.body.data.medicare.patients, 21);
    assert.equal(health.body.data.medicare.sourceRows, 21, 'health sourceRows follows the purged count');
    assert.ok(
      !health.body.data.warnings.includes('medicare_metadata_count_mismatch'),
      'a runtime month-rollover purge must not leave health degraded',
    );
  });

  await t.test('detail route refuses excluded/no-expiry/expired rows; random-valid returns only eligible rows', async () => {
    for (const excluded of ['p5', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK', 'pN', 'pX']) {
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

    for (let i = 0; i < 12; i += 1) {
      const r = await getJson('/api/medicare/random-valid');
      assert.equal(r.status, 200);
      assert.ok(VALID_COMPLETE_IDS.has(r.body.patient_id), 'random pick must be complete + checksum verified + valid expiry');
      assert.equal(r.body.medicare_valid, 1);
      assert.equal(r.body.name_status, 'ok');
      assert.ok(r.body.medicare_number && r.body.dob_iso && r.body.full_name && r.body.expiry_best_date);
    }
  });

  await t.test('CSV export contains only listed rows, soonest expiry first', async () => {
    const res = await fetch(`${baseUrl}/api/medicare/export.csv`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    const ids = lines.slice(1).map((line) => line.split(',')[0].replace(/^"|"$/g, ''));
    assert.deepEqual(ids, LISTED_IDS);
    for (const excluded of ['p5', 'p6', 'p7', 'p8', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK', 'pN', 'pX']) {
      assert.ok(!ids.includes(excluded), `excluded row ${excluded} must not be exported`);
    }
    assert.ok(!text.includes('Test November'), 'no-expiry row name must not be exported');
    assert.ok(!text.includes('Test Xray'), 'expired row name must not be exported');
    assert.match(text, /Pauline Winstanley/);
    assert.doesNotMatch(text, /PATIENT|Title Mr First Name|Mother Parent|Summary Printed|Fracp/);
  });

  await t.test('MedicareView renders the single remaining stat and Request Afterpay ID generator', async () => {
    const html = await renderMedicareView();
    assert.match(html, /data-testid="afterpay-generator"/);
    assert.match(html, /data-testid="medicare-request-afterpay-id"/);
    assert.match(html, /Request Afterpay ID/);
    assert.match(html, /data-testid="afterpay-remaining-stat"/);
    assert.match(html, /Medicares for Afterpay remaining \(with EXP\)/);
    assert.match(html, /data-testid="afterpay-remaining-count"/);
    assert.match(html, /data-testid="afterpay-used-list"/);
    assert.match(html, /Used for Afterpay \/\/ Mark-off history/);
    assert.equal((html.match(/data-testid="afterpay-remaining-stat"/g) ?? []).length, 1, 'only one summary stat is rendered');
    assert.doesNotMatch(html, /data-testid="afterpay-generated-details"/);
    assert.doesNotMatch(html, /data-testid="medicare-afterpay-use"/);
    assert.doesNotMatch(html, /data-testid="tracked-afterpay-use"/);
    assert.doesNotMatch(html, /Tracked Afterpay Use/);
    assert.doesNotMatch(html, /Choose random valid Medicare/);
    assert.match(html, /Medicares without an expiry are hidden, and expired records are deleted\./);
  });

  await t.test('detail Afterpay action only offers marking for eligible records', async () => {
    const mod = await loadMedicareViewModule();
    const eligible = mod.renderAction({ eligibility: 'eligible', marking: false, onMark: () => {} });
    assert.match(eligible, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(eligible, /Mark as used for Afterpay/);

    const unverified = mod.renderAction({ eligibility: 'checksum_unverified', marking: false, onMark: () => {} });
    assert.doesNotMatch(unverified, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(unverified, /data-testid="medicare-detail-checksum-unverified"/);
    assert.match(unverified, /not eligible for Afterpay/);

    const expired = mod.renderAction({ eligibility: 'expiry_invalid', marking: false, onMark: () => {} });
    assert.doesNotMatch(expired, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(expired, /data-testid="medicare-detail-expiry-ineligible"/);

    const used = mod.renderAction({ eligibility: 'used', marking: false, onMark: () => {} });
    assert.doesNotMatch(used, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(used, /data-testid="medicare-detail-afterpay-used"/);
  });

  await t.test('legacy Afterpay pick/mark/history/undo remains compatible and rejects ineligible rows', async () => {
    const postMark = (patientId) =>
      fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patientId }),
      });

    const initial = await getJson('/api/medicare/afterpay/used');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.used, 0);
    assert.equal(initial.body.available, 9, 'only checksum-verified listed records with a valid expiry are eligible');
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
    const defaultList = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultList.body.total, 9, 'used records disappear from the default remaining list');
    assert.ok(!defaultList.body.rows.some((r) => r.patient_id === firstId));

    const summaryOne = await getJson('/api/medicare/summary');
    assert.equal(summaryOne.body.afterpayUsed, 1);
    assert.equal(summaryOne.body.afterpayAvailable, 8);

    const usedOne = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedOne.body.used, 1);
    assert.equal(usedOne.body.available, 8);
    assert.equal(usedOne.body.records[0].patient_id, firstId);
    assert.equal(usedOne.body.records[0].full_name, pick.body.full_name);
    assert.equal(usedOne.body.records[0].medicare_number, pick.body.medicare_number);

    // Validation: missing patientId -> 400, unknown/incomplete/no-expiry/expired/checksum-failed -> 404.
    const missingBody = await fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingBody.status, 400);
    for (const ineligible of ['p5', 'pN', 'pX', 'p9']) {
      const res = await postMark(ineligible);
      assert.equal(res.status, 404, `${ineligible} must not be markable for Afterpay`);
    }

    // Undo releases the record and it returns to the remaining list.
    const undoRes = await fetch(`${baseUrl}/api/medicare/afterpay/mark/${firstId}`, { method: 'DELETE' });
    assert.equal(undoRes.status, 200);
    assert.equal((await undoRes.json()).removed, true);
    const summaryUndo = await getJson('/api/medicare/summary');
    assert.equal(summaryUndo.body.afterpayUsed, 0);
    assert.equal(summaryUndo.body.afterpayAvailable, 9);
    const detailAfterUndo = await getJson(`/api/medicare/patients/${firstId}`);
    assert.equal(detailAfterUndo.body.afterpay_used, false);
    const defaultAfterUndo = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultAfterUndo.body.total, 10);
    assert.ok(defaultAfterUndo.body.rows.some((r) => r.patient_id === firstId));
  });

  await t.test('Request Afterpay ID: one POST picks, auto-marks used, hides from list and updates counts; exhaustion and undo', async () => {
    const requestAfterpay = () => fetch(`${baseUrl}/api/medicare/afterpay/request`, { method: 'POST' });

    const firstRes = await requestAfterpay();
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.ok(VALID_COMPLETE_IDS.has(first.patient.patient_id));
    assert.ok(first.patient.expiry_best_date && first.patient.medicare_number && first.patient.dob_iso && first.patient.full_name);
    assert.equal(first.patient.afterpay_used, true, 'generated record is already marked used');
    assert.equal(first.patient.afterpay_used_at, first.record.used_at);
    assert.equal(first.record.patient_id, first.patient.patient_id);
    assert.equal(first.record.medicare_number, first.patient.medicare_number);
    assert.equal(first.record.full_name, first.patient.full_name);
    assert.match(first.record.expiry_display, /^\d{2}\/\d{4}$/);
    assert.equal(first.used, 1);
    assert.equal(first.available, 8);

    const detail = await getJson(`/api/medicare/patients/${first.patient.patient_id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.afterpay_used, true);
    assert.equal(detail.body.afterpay_used_at, first.record.used_at);
    const defaultAfterOne = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultAfterOne.body.total, 9);
    assert.ok(!defaultAfterOne.body.rows.some((r) => r.patient_id === first.patient.patient_id));
    const usedAfterOne = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedAfterOne.body.used, 1);
    assert.equal(usedAfterOne.body.available, 8);
    assert.equal(usedAfterOne.body.records[0].patient_id, first.patient.patient_id);
    const summaryOne = await getJson('/api/medicare/summary');
    assert.equal(summaryOne.body.afterpayUsed, 1);
    assert.equal(summaryOne.body.afterpayAvailable, 8);

    const seen = new Set([first.patient.patient_id]);
    for (let i = 0; i < 8; i += 1) {
      const res = await requestAfterpay();
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(VALID_COMPLETE_IDS.has(body.patient.patient_id));
      assert.ok(!seen.has(body.patient.patient_id), 'generator never repeats a used record');
      seen.add(body.patient.patient_id);
      assert.equal(body.patient.afterpay_used, true);
      assert.equal(body.patient.afterpay_used_at, body.record.used_at);
      assert.equal(body.used, i + 2);
      assert.equal(body.available, 7 - i);
    }
    assert.equal(seen.size, 9);

    const exhausted = await requestAfterpay();
    assert.equal(exhausted.status, 404, 'no unused eligible record remains');
    const nextExhausted = await getJson('/api/medicare/afterpay/next');
    assert.equal(nextExhausted.status, 404);
    const summaryAll = await getJson('/api/medicare/summary');
    assert.equal(summaryAll.body.afterpayUsed, 9);
    assert.equal(summaryAll.body.afterpayAvailable, 0);
    const usedAll = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedAll.body.used, 9);
    assert.equal(usedAll.body.available, 0);
    assert.equal(usedAll.body.records.length, 9);
    // Only p9 (checksum-failed, unused, listed) remains in the default table.
    const defaultAll = await getJson('/api/medicare/patients?limit=100');
    assert.deepEqual(defaultAll.body.rows.map((r) => r.patient_id), ['p9']);

    // Undo the first generated record: it returns to the remaining list and count.
    const undoRes = await fetch(
      `${baseUrl}/api/medicare/afterpay/mark/${encodeURIComponent(first.patient.patient_id)}`,
      { method: 'DELETE' },
    );
    assert.equal(undoRes.status, 200);
    assert.equal((await undoRes.json()).removed, true);
    const summaryUndo = await getJson('/api/medicare/summary');
    assert.equal(summaryUndo.body.afterpayUsed, 8);
    assert.equal(summaryUndo.body.afterpayAvailable, 1);
    const defaultUndo = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultUndo.body.total, 2);
    assert.ok(defaultUndo.body.rows.some((r) => r.patient_id === first.patient.patient_id));
    assert.ok(defaultUndo.body.rows.some((r) => r.patient_id === 'p9'));
    const nextAfterUndo = await getJson('/api/medicare/afterpay/next');
    assert.equal(nextAfterUndo.status, 200);
    assert.equal(nextAfterUndo.body.patient_id, first.patient.patient_id);
  });
});
