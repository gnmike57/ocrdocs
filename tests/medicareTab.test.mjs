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
 *   - the MedicareView header exposes the "Choose random valid Medicare" button.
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
  baseRow('p5', { dob_iso: '' }),
  baseRow('p6', { name_status: 'form_label', full_name: 'PATIENT DETAILS', name_display: '' }),
  baseRow('p7', { name_status: 'missing', full_name: '', name_display: '' }),
  baseRow('p8', { medicare_number: '' }),
];

const fixturePath = path.join(tempDir, 'medicare_index.json');
fs.writeFileSync(fixturePath, JSON.stringify(fixtureRows));
const COMPLETE_IDS = ['p1', 'p2', 'p3', 'p4', 'p9'];
const VALID_COMPLETE_IDS = new Set(['p1', 'p2', 'p3', 'p4']);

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

test('Medicare tab: complete rows only, expiry featured first, random valid button', async (t) => {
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
    assert.equal(total, 5, 'only the five complete rows are listed');
    assert.equal(sort, 'expiry_best_date', 'default sort is expiry date (featured first)');
    assert.deepEqual(rows.map((r) => r.patient_id), ['p2', 'p1', 'p3', 'p4', 'p9']);
    for (const row of rows) {
      assert.ok(row.medicare_number.trim(), 'every listed row has a Medicare number');
      assert.ok(row.dob_iso.trim(), 'every listed row has a DOB');
      assert.ok(row.full_name.trim(), 'every listed row has a full name');
      assert.equal(row.name_status, 'ok');
      assert.ok(!['p5', 'p6', 'p7', 'p8'].includes(row.patient_id));
    }
    assert.deepEqual(
      rows.map((r) => r.expiry_featured),
      [true, true, false, false, false],
      'expiry rows are featured first, no-expiry rows last',
    );
    // Soonest expiry first within the featured group.
    assert.equal(rows[0].expiry_best_date, '2026-11-01');
    assert.equal(rows[1].expiry_best_date, '2030-05-01');
  });

  await t.test('expiry grouping holds under every sort direction and filters', async () => {
    const byId = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=asc');
    assert.deepEqual(byId.body.rows.map((r) => r.patient_id), ['p1', 'p2', 'p3', 'p4', 'p9']);
    const desc = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=desc');
    assert.deepEqual(desc.body.rows.map((r) => r.patient_id), ['p2', 'p1', 'p9', 'p4', 'p3']);
    const withExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=with');
    assert.equal(withExpiry.body.total, 2);
    assert.ok(withExpiry.body.rows.every((r) => r.expiry_featured === true));
    const withoutExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=without');
    assert.equal(withoutExpiry.body.total, 3);
    assert.ok(withoutExpiry.body.rows.every((r) => r.expiry_featured === false));
    // A filter that conflicts with completeness returns zero rather than leaking a row.
    const absent = await getJson('/api/medicare/patients?limit=100&medicare_state=absent');
    assert.equal(absent.body.total, 0);
  });

  await t.test('summary reports complete-row counts and excluded incomplete rows', async () => {
    const res = await getJson('/api/medicare/summary');
    assert.equal(res.status, 200);
    const s = res.body;
    assert.equal(s.patients, 9);
    assert.equal(s.completePatients, 5);
    assert.equal(s.completeWithExpiry, 2);
    assert.equal(s.completeWithoutExpiry, 3);
    assert.equal(s.completeVerified, 4);
    assert.equal(s.excludedIncomplete, 4);
  });

  await t.test('detail route refuses incomplete rows; random-valid returns only valid complete rows', async () => {
    const missing = await getJson('/api/medicare/patients/p5');
    assert.equal(missing.status, 404);
    const complete = await getJson('/api/medicare/patients/p1');
    assert.equal(complete.status, 200);
    assert.equal(complete.body.patient_id, 'p1');
    assert.deepEqual(complete.body.sources, ['synthetic-a.pdf', 'synthetic-b.pdf']);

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
    assert.deepEqual(ids, ['p2', 'p1', 'p3', 'p4', 'p9']);
    for (const excluded of ['p5', 'p6', 'p7', 'p8']) {
      assert.ok(!text.includes(excluded), `excluded row ${excluded} must not be exported`);
    }
  });

  await t.test('MedicareView renders the Choose random valid Medicare button', async () => {
    const html = await renderMedicareView();
    assert.match(html, /Choose random valid Medicare/);
    assert.match(html, /data-testid="medicare-random-valid"/);
    assert.match(html, /all of a Medicare number, a DOB and a full name/i);
  });
});
