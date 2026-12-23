/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare tab rules (synthetic fixtures only):
 *   - EVERY retained profile is listed: complete rows (Medicare number + DOB +
 *     usable full name) plus useful partial rows (Medicare number + a raw name
 *     clue/email + any expiry token), including expired/no-DOB/no-expiry rows;
 *     strictly empty/unusable rows fail retention and are never imported;
 *   - raw partial names are preserved (still non-'ok') for reference and search,
 *     while complete profiles are cleaned;
 *   - richest profiles are ordered first: complete+effective-unexpired,
 *     complete+past-expiry, complete+no-canonical-expiry, then
 *     partial+effective-unexpired, partial+past-expiry, partial+no-canonical-
 *     expiry; the chosen sort applies inside each tier; expired expiry months
 *     roll forward in five-year Medicare validity steps (effective expiry), so
 *     fixture expiries in 2026-09 become 2031-09;
 *   - the Afterpay generator is strict-first with fallthrough: complete,
 *     checksum-verified, effective-unexpired rows are emitted first in
 *     deterministic quality/completeness order (tier, field richness, soonest
 *     expiry, patient id), then every remaining retained unused profile in the
 *     same quality order; all retained rows are markable;
 *   - displayed `available` counts (`afterpayAvailable`, `/afterpay/used`,
 *     request result) cover retained unused profiles, while `eligible` /
 *     `afterpayEligible` count the strict-first pool (complete + checksum-verified
 *     + effective unexpired expiry);
 *   - POST /api/medicare/afterpay/request is the one-click generator: picks the
 *     next unused retained record (strict-first), marks it used for Afterpay and
 *     returns details;
 *   - GET /api/medicare/afterpay/next + POST mark + DELETE mark remain for
 *     compatibility (pick, idempotent mark, history, undo);
 *   - the MedicareView header exposes the single remaining stat and the
 *     "Request Afterpay ID" generator button above the retained table.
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
    expiry_tokens: '',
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

// Complete + checksum-valid + future effective expiry (strict-first pool):
//   p1,p2,p3,p4,pA,pB,pC,pH,pJ,pX (pX's raw 2026-09 expiry rolls forward to 2031-09).
// Complete but checksum-failed + future expiry: p9 (retained tier 0, fallback pool).
// Complete + valid but NO canonical expiry: pN (retained tier 2, fallback pool).
// Complete + valid + EXPIRED raw expiry (2026-09-01): pX (rolled forward to 2031-09,
//   tier 0, strict-first pool).
// Partial rows with Medicare number + name clue + expiry token:
//   tier 3 (future effective expiry): p5 (no DOB, usable cleaned name), p6 (form label),
//     p7 (missing name, matched by email), pF (form label, richer profile), pG (prose),
//     pI (document heading), pK (qualification debris), pE (raw 2026-09 rolls to 2031-09);
//   tier 5 (no canonical expiry, raw token only): pD.
// Non-retained rows (never imported/persisted):
//   p8 (no Medicare number), pR (no name clue/email), pS (no expiry token, no DOB).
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
    // Extra profile fields make p2 the richest strict-eligible row, proving the
    // generator orders by quality/completeness rather than by list/expiry order.
    email: 'fixture2@example.test',
    phone: '0400000002',
    mrn: 'FIXTURE-MRN-2',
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
  // Partial: no DOB, usable cleaned name, future canonical expiry + token.
  baseRow('p5', {
    full_name: 'Test Foxtrot',
    name_display: 'Test Foxtrot',
    dob_iso: '',
    expiry_tokens: '04/2028',
    expiry_best_date: '2028-04-01',
    expiry_best_precision: 'day',
  }),
  // Partial: form-label raw name preserved, future canonical expiry + token.
  baseRow('p6', {
    name_status: 'form_label',
    full_name: 'PATIENT DETAILS',
    name_display: '',
    expiry_tokens: '06/2028',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Partial: no name at all, retained through email clue + future expiry token.
  baseRow('p7', {
    name_status: 'missing',
    full_name: '',
    name_display: '',
    email: 'fixture7@example.test',
    expiry_tokens: '07/2028',
    expiry_best_date: '2028-07-01',
    expiry_best_precision: 'day',
  }),
  // Non-retained: no Medicare number.
  baseRow('p8', {
    medicare_number: '',
    expiry_tokens: '06/2028',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Partial: invalid raw name, no canonical expiry, raw token only (tier 5).
  baseRow('pD', {
    full_name: 'Title Mr First Name Joel',
    name_display: 'Title Mr First Name Joel',
    title: 'Mr',
    dob_iso: '1995-03-06',
    medicare_number: '8123456715',
    expiry_tokens: '01/2024',
    expiry_best_date: '',
  }),
  // Partial: raw expired canonical expiry (2026-09-01) + token; import rolls it
  // forward five years to 2031-09-01 (tier 3).
  baseRow('pE', {
    full_name: 'Mother Parent DOB',
    name_display: 'Mother Parent DOB',
    dob_iso: '2012-01-02',
    medicare_number: '8123456716',
    expiry_tokens: '09/2026',
    expiry_best_date: '2026-09-01',
    expiry_best_precision: 'day',
  }),
  // Partial: form-label raw name, same future expiry as p6 but richer (email + address)
  // so the richness tiebreaker orders pF before p6 inside tier 3.
  baseRow('pF', {
    full_name: 'Title Mrs First Name Leigh',
    name_display: 'Title Mrs First Name Leigh',
    dob_iso: '1959-05-30',
    medicare_number: '8123456717',
    email: 'fixture.f@example.test',
    address_full: '1 Fixture Street',
    expiry_tokens: '06/2028',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Partial: a lowercase prose sentence mis-read from the source document.
  baseRow('pG', {
    full_name: 'status if changes occurred following',
    name_display: 'status if changes occurred following',
    dob_iso: '1980-02-02',
    medicare_number: '8123456718',
    expiry_tokens: '05/2028',
    expiry_best_date: '2028-05-01',
    expiry_best_precision: 'day',
  }),
  // Partial: title-cased document heading — artifact tokens leave no real name.
  baseRow('pI', {
    full_name: 'Summary Printed',
    name_display: 'Summary Printed',
    dob_iso: '1981-03-03',
    medicare_number: '8123456719',
    expiry_tokens: '08/2028',
    expiry_best_date: '2028-08-01',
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
    expiry_tokens: '09/2028',
    expiry_best_date: '2028-09-01',
    expiry_best_precision: 'day',
  }),
  // Complete + checksum-valid but no expiry: retained, ordered after complete expiry rows.
  baseRow('pN', {
    full_name: 'Test November',
    name_display: 'Test November',
    dob_iso: '1982-11-11',
    medicare_number: '8123456723',
    expiry_best_date: '',
  }),
  // Complete + checksum-valid; raw expiry month already passed (2026-09 < current
  // month) so import rolls it forward five years to 2031-09-01 (tier 0, strict).
  baseRow('pX', {
    full_name: 'Test Xray',
    name_display: 'Test Xray',
    dob_iso: '1983-12-12',
    medicare_number: '8123456724',
    expiry_tokens: '09/2026',
    expiry_best_date: '2026-09-01',
    expiry_best_precision: 'day',
  }),
  // Non-retained: no name clue or email despite Medicare + expiry token.
  baseRow('pR', {
    name_status: 'missing',
    full_name: '',
    name_display: '',
    title: '',
    surname: '',
    given_name: '',
    middle_names: '',
    email: '',
    expiry_tokens: '06/2028',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
  // Non-retained: partial (no DOB) and no expiry token.
  baseRow('pS', {
    full_name: 'Test Sierra',
    name_display: 'Test Sierra',
    dob_iso: '',
    expiry_tokens: '',
    expiry_best_date: '2028-06-01',
    expiry_best_precision: 'day',
  }),
];

const fixturePath = path.join(tempDir, 'medicare_index.json');
fs.writeFileSync(fixturePath, JSON.stringify(fixtureRows));
const LISTED_IDS = [
  // Tier 0 — complete + effective unexpired expiry, soonest first (pX rolled
  // forward to 2031-09-01 sits last in the tier).
  'p3',
  'p4',
  'pA',
  'p2',
  'pC',
  'p9',
  'pH',
  'pJ',
  'pB',
  'p1',
  'pX',
  // Tier 2 — complete + no canonical expiry.
  'pN',
  // Tier 3 — partial + effective unexpired expiry, soonest first (pF richer than
  // p6 at the same expiry; pE rolled forward to 2031-09-01 sits last in the tier).
  'p5',
  'pG',
  'pF',
  'p6',
  'p7',
  'pI',
  'pK',
  'pE',
  // Tier 5 — partial + no canonical expiry.
  'pD',
];
const LISTED_BY_ID_ASC = [
  'p1',
  'p2',
  'p3',
  'p4',
  'p9',
  'pA',
  'pB',
  'pC',
  'pH',
  'pJ',
  'pX',
  'pN',
  'p5',
  'p6',
  'p7',
  'pE',
  'pF',
  'pG',
  'pI',
  'pK',
  'pD',
];
const LISTED_BY_ID_DESC = [
  'pX',
  'pJ',
  'pH',
  'pC',
  'pB',
  'pA',
  'p9',
  'p4',
  'p3',
  'p2',
  'p1',
  'pN',
  'pK',
  'pI',
  'pG',
  'pF',
  'pE',
  'p7',
  'p6',
  'p5',
  'pD',
];
const VALID_COMPLETE_IDS = new Set(['p1', 'p2', 'p3', 'p4', 'pA', 'pB', 'pC', 'pH', 'pJ', 'pX']);
// Strict-first quality order: p2 (richest), p1 (address backfilled into
// suburb/state/postcode), then the 9-field profiles by soonest effective expiry
// (pX's rolled-forward 2031-09-01 last).
const GENERATOR_ORDER = ['p2', 'p1', 'p3', 'p4', 'pA', 'pC', 'pH', 'pJ', 'pB', 'pX'];
// Remaining retained pool in quality order once the strict-first pool is used:
// p9 (tier 0, checksum failed), pN (tier 2, no expiry), tier 3 by richness DESC
// then expiry ASC (pF richest first; p5 lowest richness last), then pD (tier 5).
const FALLTHROUGH_ORDER = ['p9', 'pN', 'pF', 'pG', 'p6', 'p7', 'pI', 'pK', 'pE', 'p5', 'pD'];
const FULL_GENERATOR_ORDER = [...GENERATOR_ORDER, ...FALLTHROUGH_ORDER];
const PARTIAL_IDS = ['p5', 'p6', 'p7', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK'];
const COMPLETE_IDS = new Set([
  'p1',
  'p2',
  'p3',
  'p4',
  'p9',
  'pA',
  'pB',
  'pC',
  'pH',
  'pJ',
  'pN',
  'pX',
]);
const EXCLUDED_IDS = ['p8', 'pR', 'pS'];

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

test('Medicare tab: retained complete/partial population, richest-first ordering, Afterpay ID generator and tracked marks', async (t) => {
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

  await t.test('list contains every retained complete/partial row, richest first with expired and partial last', async () => {
    const res = await getJson('/api/medicare/patients?limit=100');
    assert.equal(res.status, 200);
    const { rows, total, sort } = res.body;
    assert.equal(total, 21, 'complete rows and useful partial rows are listed; non-retained rows are not');
    assert.equal(sort, 'expiry_best_date', 'default sort is expiry date (soonest first inside each tier)');
    assert.deepEqual(rows.map((r) => r.patient_id), LISTED_IDS);
    assert.deepEqual(
      rows.map((r) => r.expiry_featured),
      [...Array(11).fill(true), ...Array(10).fill(false)],
      'only complete rows with an effective unexpired expiry are expiry-featured',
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
        '2031-09-01',
        '',
        '2028-04-01',
        '2028-05-01',
        '2028-06-01',
        '2028-06-01',
        '2028-07-01',
        '2028-08-01',
        '2028-09-01',
        '2031-09-01',
        '',
      ],
    );

    const byRow = Object.fromEntries(rows.map((r) => [r.patient_id, r]));
    for (const excluded of EXCLUDED_IDS) {
      assert.equal(byRow[excluded], undefined, `${excluded} is not retained`);
    }
    for (const row of rows) {
      assert.ok(row.medicare_number.trim(), 'every retained row has a Medicare number');
      if (COMPLETE_IDS.has(row.patient_id)) {
        assert.ok(row.full_name.trim(), 'every complete row has a cleaned full name');
        assert.ok(row.dob_iso.trim(), 'every complete row has a DOB');
        // No complete row may expose form-label artifacts in its displayed name.
        assert.doesNotMatch(
          row.full_name,
          /\b(patient|title|first name|mother|parent|dob|address|po|box|unit|summary|printed|fracp|mbbs)\b/i,
        );
      }
    }

    // Cleaned complete names: artifact tokens stripped, ALL-CAPS title-cased, honorific kept.
    assert.equal(byRow.pA.full_name, 'Pauline Winstanley');
    assert.equal(byRow.pA.name_display, 'Pauline Winstanley');
    assert.equal(byRow.pB.full_name, 'Mr Ross Howard');
    assert.equal(byRow.pB.title, 'Mr');
    assert.equal(byRow.pB.given_name, 'Ross');
    assert.equal(byRow.pB.surname, 'Howard');
    assert.equal(byRow.pC.full_name, 'Jaiden Jeynes');
    assert.equal(byRow.pC.given_name, 'Jaiden');
    assert.equal(byRow.pC.surname, 'Jeynes');
    assert.equal(byRow.pH.full_name, 'Mrs Sarah Clements');
    assert.equal(byRow.pJ.full_name, 'Rose Beverley');
    assert.ok(!byRow.pH.full_name.includes('Po Box'));
    assert.ok(!byRow.pJ.full_name.includes('Unit'));

    // Partial rows keep their raw extracted names (still non-'ok') for reference/search.
    assert.equal(byRow.p5.name_status, 'ok');
    assert.equal(byRow.p5.full_name, 'Test Foxtrot');
    assert.equal(byRow.p5.dob_iso, '');
    assert.equal(byRow.p6.name_status, 'form_label');
    assert.equal(byRow.p6.full_name, 'PATIENT DETAILS');
    assert.equal(byRow.p6.name_display, 'PATIENT DETAILS');
    assert.equal(byRow.p7.name_status, 'missing');
    assert.equal(byRow.p7.full_name, '');
    assert.equal(byRow.p7.email, 'fixture7@example.test');
    assert.equal(byRow.pD.name_status, 'incomplete');
    assert.equal(byRow.pD.full_name, 'Title Mr First Name Joel');
    assert.equal(byRow.pD.title, 'Mr', 'raw title is preserved for invalid cleaned names');
    assert.equal(byRow.pD.expiry_best_date, '');
    assert.equal(byRow.pD.expiry_tokens, '01/2024');
    assert.equal(byRow.pE.name_status, 'missing');
    assert.equal(byRow.pE.full_name, 'Mother Parent DOB');
    assert.equal(byRow.pE.expiry_best_date, '2031-09-01');
    assert.equal(byRow.pF.name_status, 'incomplete');
    assert.equal(byRow.pF.full_name, 'Title Mrs First Name Leigh');
    assert.equal(byRow.pG.name_status, 'suspect');
    assert.equal(byRow.pG.full_name, 'status if changes occurred following');
    assert.equal(byRow.pI.name_status, 'missing');
    assert.equal(byRow.pI.full_name, 'Summary Printed');
    assert.equal(byRow.pK.name_status, 'incomplete');
    assert.equal(byRow.pK.full_name, 'Fracp Hunter Neurology Mbbs');
    assert.equal(byRow.pX.expiry_best_date, '2031-09-01');
    assert.equal(byRow.pN.expiry_best_date, '');

    // Free-text field cleanup and address location backfill.
    assert.equal(byRow.p1.state, 'NSW');
    assert.equal(byRow.p1.postcode, '2330');
    assert.equal(byRow.p1.suburb, 'Singleton');
    assert.equal(byRow.p1.address_full, '9 Example Road, Singleton NSW 2330');
    assert.equal(byRow.pA.referrer, '');
    assert.equal(byRow.pA.tests, '');
    assert.equal(byRow.pB.address_full, '');
  });

  await t.test('sort/filters keep tiers first and surface expired/no-expiry/partial rows', async () => {
    const byId = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=asc');
    assert.deepEqual(byId.body.rows.map((r) => r.patient_id), LISTED_BY_ID_ASC);
    const desc = await getJson('/api/medicare/patients?limit=100&sort=patient_id&dir=desc');
    assert.deepEqual(desc.body.rows.map((r) => r.patient_id), LISTED_BY_ID_DESC);

    const currentMonthStart = (() => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    })();
    const withExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=with');
    assert.equal(withExpiry.body.total, 19, 'effective-unexpired expiry rows include complete + partial');
    assert.ok(withExpiry.body.rows.every((r) => r.expiry_best_date && r.expiry_best_date >= currentMonthStart));
    assert.ok(withExpiry.body.rows.some((r) => r.patient_id === 'p5'));
    assert.ok(withExpiry.body.rows.some((r) => r.patient_id === 'p9'));
    assert.ok(withExpiry.body.rows.some((r) => r.patient_id === 'pX' || r.patient_id === 'pE'));
    assert.ok(!withExpiry.body.rows.some((r) => ['pN', 'pD'].includes(r.patient_id)));

    const withoutExpiry = await getJson('/api/medicare/patients?limit=100&expiry_state=without');
    assert.equal(withoutExpiry.body.total, 2, 'no-canonical-expiry rows are listable');
    assert.deepEqual(withoutExpiry.body.rows.map((r) => r.patient_id), ['pN', 'pD']);
    assert.equal(withoutExpiry.body.rows[0].expiry_featured, false);

    const expired = await getJson('/api/medicare/patients?limit=100&expiry_state=expired');
    assert.equal(expired.body.total, 0, 'past expiry months roll forward so no retained row stays expired');
    assert.deepEqual(expired.body.rows, []);

    const expiringSoon = await getJson('/api/medicare/patients?limit=100&expiry_state=expiring_soon');
    assert.equal(expiringSoon.body.total, 0, 'no fixture expiry falls in the current 4-month window');
    const absent = await getJson('/api/medicare/patients?limit=100&medicare_state=absent');
    assert.equal(absent.body.total, 0, 'retained rows always carry a Medicare number');
    const missingNames = await getJson('/api/medicare/patients?limit=100&name_status=missing');
    assert.deepEqual(missingNames.body.rows.map((r) => r.patient_id), ['p7', 'pI', 'pE']);

    // Raw partial names/emails remain searchable through search_blob.
    const rawNameSearch = await getJson('/api/medicare/patients?limit=100&q=Summary%20Printed');
    assert.deepEqual(rawNameSearch.body.rows.map((r) => r.patient_id), ['pI']);
    const emailSearch = await getJson('/api/medicare/patients?limit=100&q=fixture7%40example.test');
    assert.deepEqual(emailSearch.body.rows.map((r) => r.patient_id), ['p7']);
  });

  await t.test('summary reports retained/complete/partial counts and expired rows survive reads', async () => {
    const res = await getJson('/api/medicare/summary');
    assert.equal(res.status, 200);
    const s = res.body;
    assert.equal(s.patients, 21, 'non-retained fixture rows were skipped on import');
    assert.equal(s.retainedPatients, 21, 'all persisted rows are retained profiles');
    assert.equal(s.completePatients, 12, 'complete rows include checksum-failed, no-expiry and expired');
    assert.equal(s.completeWithExpiry, 11);
    assert.equal(s.completeWithoutExpiry, 1);
    assert.equal(s.completeVerified, 11, 'p9 checksum failed; pN/pX are complete + valid');
    assert.equal(s.completeExpired, 0, 'rolled-forward expiries leave no complete row expired');
    assert.equal(s.completeExpiringSoon, 0);
    assert.equal(s.partialPatients, 9, 'useful partial profiles are retained');
    assert.equal(s.excludedIncomplete, 0, 'non-retained rows are removed before/at import');
    assert.equal(s.withExpiry, 19, '11 complete + 8 partial rows carry an accepted stored expiry');
    assert.equal(s.expired, 0, 'rolled-forward expiries leave no retained row expired');
    assert.equal(s.afterpayUsed, 0);
    assert.equal(s.afterpayAvailable, 21, 'available counts every retained unused profile');
    assert.equal(s.afterpayEligible, 10, 'strict-first pool is complete + checksum-verified + effective unexpired expiry');

    // Repeated API reads must never purge expired retained rows or their sources.
    await getJson('/api/medicare/patients?limit=100&expiry_state=expired');
    await getJson('/api/medicare/patients/pX');
    const check = openDb();
    try {
      const count = (sql, arg) => check.prepare(sql).get(arg).n;
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pX'), 1, 'expired complete row retained');
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pN'), 1, 'no-expiry row retained');
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'p6'), 1, 'partial row retained');
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', 'pD'), 1, 'partial no-expiry row retained');
      assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patient_sources WHERE patient_id = ?', 'pX'), 2, 'retained row sources preserved');
      for (const excluded of EXCLUDED_IDS) {
        assert.equal(count('SELECT COUNT(*) AS n FROM medicare_patients WHERE patient_id = ?', excluded), 0, `${excluded} is not persisted`);
      }
      const meta = check.prepare('SELECT row_count FROM medicare_index_meta WHERE id = 1').get();
      assert.equal(meta.row_count, 21, 'metadata count matches the retained rows');
    } finally {
      check.close();
    }

    const health = await getJson('/api/health?deep=1');
    assert.equal(health.status, 200);
    assert.equal(health.body.data.medicare.patients, 21);
    assert.equal(health.body.data.medicare.sourceRows, 21, 'health sourceRows follows the retained import count');
    assert.ok(
      !health.body.data.warnings.includes('medicare_metadata_count_mismatch'),
      'retained expired rows must not leave health degraded',
    );
  });

  await t.test('detail route exposes retained partial/expired/no-DOB/no-expiry rows; compatibility picker is strict-first and quality-ordered', async () => {
    for (const excluded of EXCLUDED_IDS) {
      const missing = await getJson(`/api/medicare/patients/${excluded}`);
      assert.equal(missing.status, 404, `${excluded} must not be accessible by id`);
    }
    for (const retainedId of ['p5', 'p6', 'p7', 'pD', 'pE', 'pF', 'pG', 'pI', 'pK', 'pN', 'pX']) {
      const detail = await getJson(`/api/medicare/patients/${retainedId}`);
      assert.equal(detail.status, 200, `${retainedId} must be readable by id`);
      assert.equal(detail.body.patient_id, retainedId);
    }
    const complete = await getJson('/api/medicare/patients/p1');
    assert.equal(complete.status, 200);
    assert.equal(complete.body.patient_id, 'p1');
    assert.deepEqual(complete.body.sources, ['synthetic-a.pdf', 'synthetic-b.pdf']);
    const cleaned = await getJson('/api/medicare/patients/pA');
    assert.equal(cleaned.status, 200);
    assert.equal(cleaned.body.full_name, 'Pauline Winstanley');
    const rawPartial = await getJson('/api/medicare/patients/p6');
    assert.equal(rawPartial.status, 200);
    assert.equal(rawPartial.body.name_status, 'form_label');
    assert.equal(rawPartial.body.full_name, 'PATIENT DETAILS');
    const emailPartial = await getJson('/api/medicare/patients/p7');
    assert.equal(emailPartial.status, 200);
    assert.equal(emailPartial.body.email, 'fixture7@example.test');
    const expiredComplete = await getJson('/api/medicare/patients/pX');
    assert.equal(expiredComplete.status, 200);
    assert.equal(expiredComplete.body.expiry_best_date, '2031-09-01');

    for (let i = 0; i < 12; i += 1) {
      const r = await getJson('/api/medicare/random-valid');
      assert.equal(r.status, 200);
      assert.ok(VALID_COMPLETE_IDS.has(r.body.patient_id), 'random pick must be complete + checksum verified + effective unexpired expiry');
      assert.equal(r.body.medicare_valid, 1);
      assert.equal(r.body.name_status, 'ok');
      assert.ok(r.body.medicare_number && r.body.dob_iso && r.body.full_name && r.body.expiry_best_date);
      assert.equal(r.body.patient_id, GENERATOR_ORDER[0], 'picker returns the richest strict-first row deterministically');
    }
  });

  await t.test('CSV export contains all retained rows richest-first with raw partial names preserved', async () => {
    const res = await fetch(`${baseUrl}/api/medicare/export.csv`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    const ids = lines.slice(1).map((line) => line.split(',')[0].replace(/^"|"$/g, ''));
    assert.deepEqual(ids, LISTED_IDS);
    for (const excluded of EXCLUDED_IDS) {
      assert.ok(!ids.includes(excluded), `non-retained row ${excluded} must not be exported`);
    }
    assert.ok(text.includes('Test November'), 'complete no-expiry row is exported');
    assert.ok(text.includes('Test Xray'), 'complete rolled-forward expiry row is exported');
    assert.match(text, /09\/2031/, 'exported expiry uses the rolled-forward effective MM/YYYY');
    assert.match(text, /Pauline Winstanley/);
    // Raw partial names are exported for reference (still tagged non-ok in name_status).
    assert.match(text, /PATIENT DETAILS/);
    assert.match(text, /Title Mr First Name Joel/);
    assert.match(text, /Mother Parent DOB/);
    assert.match(text, /Summary Printed/);
    assert.match(text, /Fracp Hunter Neurology Mbbs/);
    assert.ok(!text.includes('Test Patient p8'), 'non-retained no-Medicare row must not be exported');
    assert.ok(!text.includes('Test Sierra'), 'non-retained no-token partial row must not be exported');
  });

  await t.test('MedicareView renders the single remaining stat and Request Afterpay ID generator', async () => {
    const html = await renderMedicareView();
    assert.match(html, /data-testid="afterpay-generator"/);
    assert.match(html, /data-testid="medicare-request-afterpay-id"/);
    assert.match(html, /Request Afterpay ID/);
    assert.match(html, /data-testid="afterpay-remaining-stat"/);
    assert.match(html, /Medicares for Afterpay remaining/);
    assert.doesNotMatch(html, /\(with EXP\)/);
    assert.match(html, /quality\/completeness\s+order/);
    assert.doesNotMatch(html, /generator-ready/);
    assert.doesNotMatch(html, /retained unused \/\//);
    assert.match(html, /data-testid="afterpay-remaining-count"/);
    assert.match(html, /data-testid="afterpay-used-list"/);
    assert.match(html, /Used for Afterpay \/\/ Mark-off history/);
    assert.equal((html.match(/data-testid="afterpay-remaining-stat"/g) ?? []).length, 1, 'only one summary stat is rendered');
    assert.doesNotMatch(html, /data-testid="afterpay-generated-details"/);
    assert.doesNotMatch(html, /data-testid="medicare-afterpay-use"/);
    assert.doesNotMatch(html, /data-testid="tracked-afterpay-use"/);
    assert.doesNotMatch(html, /Tracked Afterpay Use/);
    assert.doesNotMatch(html, /Choose random valid Medicare/);
    assert.match(html, /Complete profiles and useful partial profiles are listed/);
    assert.match(html, /richest first/);
    assert.match(html, /expired and partial\s+rows appear last/);
    assert.match(html, /five-year Medicare validity steps/);
    assert.match(html, /remaining\s+retained profiles/);
    assert.doesNotMatch(html, /expired records are deleted/);
  });

  await t.test('detail Afterpay action offers marking for retained records and hides only used/incomplete', async () => {
    const mod = await loadMedicareViewModule();
    const eligible = mod.renderAction({ eligibility: 'eligible', marking: false, onMark: () => {} });
    assert.match(eligible, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(eligible, /Mark as used for Afterpay/);

    const incomplete = mod.renderAction({ eligibility: 'incomplete', marking: false, onMark: () => {} });
    assert.doesNotMatch(incomplete, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(incomplete, /data-testid="medicare-detail-incomplete"/);
    assert.match(incomplete, /Not retained for Afterpay — missing identifying data/);

    // Legacy strict-only states fall through to the retained-only message.
    for (const legacy of ['checksum_unverified', 'expiry_invalid']) {
      const html = mod.renderAction({ eligibility: legacy, marking: false, onMark: () => {} });
      assert.doesNotMatch(html, /data-testid="medicare-detail-mark-afterpay"/);
      assert.match(html, /data-testid="medicare-detail-incomplete"/);
      assert.doesNotMatch(html, /not eligible for Afterpay/);
    }

    const used = mod.renderAction({ eligibility: 'used', marking: false, onMark: () => {} });
    assert.doesNotMatch(used, /data-testid="medicare-detail-mark-afterpay"/);
    assert.match(used, /data-testid="medicare-detail-afterpay-used"/);
  });

  await t.test('legacy Afterpay pick/mark/history/undo remains compatible and accepts every retained row', async () => {
    const postMark = (patientId) =>
      fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patientId }),
      });

    const initial = await getJson('/api/medicare/afterpay/used');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.used, 0);
    assert.equal(initial.body.available, 21, 'available counts every retained unused profile');
    assert.equal(initial.body.eligible, 10, 'strict-first pool is complete + checksum-verified + effective unexpired expiry');
    assert.deepEqual(initial.body.records, []);

    const pick = await getJson('/api/medicare/afterpay/next');
    assert.equal(pick.status, 200);
    assert.ok(VALID_COMPLETE_IDS.has(pick.body.patient_id));
    assert.equal(pick.body.patient_id, GENERATOR_ORDER[0], 'compatibility picker follows quality/completeness order');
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
    assert.equal(unusedList.body.total, 20, 'the used row is hidden from the remaining retained population');
    assert.ok(!unusedList.body.rows.some((r) => r.patient_id === firstId));
    const defaultList = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultList.body.total, 20, 'used records disappear from the default remaining list');
    assert.ok(!defaultList.body.rows.some((r) => r.patient_id === firstId));

    const summaryOne = await getJson('/api/medicare/summary');
    assert.equal(summaryOne.body.afterpayUsed, 1);
    assert.equal(summaryOne.body.afterpayAvailable, 20);
    assert.equal(summaryOne.body.afterpayEligible, 9);

    const usedOne = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedOne.body.used, 1);
    assert.equal(usedOne.body.available, 20);
    assert.equal(usedOne.body.eligible, 9);
    assert.equal(usedOne.body.records[0].patient_id, firstId);
    assert.equal(usedOne.body.records[0].full_name, pick.body.full_name);
    assert.equal(usedOne.body.records[0].medicare_number, pick.body.medicare_number);

    // Validation: missing patientId -> 400; retained rows outside the strict pool
    // (partial, no-expiry, checksum-failed) are accepted by the fallthrough generator,
    // while non-retained/excluded rows are rejected.
    const missingBody = await fetch(`${baseUrl}/api/medicare/afterpay/mark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingBody.status, 400);
    for (const excluded of EXCLUDED_IDS) {
      const res = await postMark(excluded);
      assert.equal(res.status, 404, `${excluded} must not be markable for Afterpay`);
    }
    for (const fallback of [...PARTIAL_IDS, 'p9', 'pN', 'pX']) {
      const res = await postMark(fallback);
      assert.equal(res.status, 200, `${fallback} is retained and markable from the fallback pool`);
      assert.equal((await res.json()).record.patient_id, fallback);
      const undoFallback = await fetch(`${baseUrl}/api/medicare/afterpay/mark/${fallback}`, {
        method: 'DELETE',
      });
      assert.equal(undoFallback.status, 200);
    }
    const afterFallbackUndo = await getJson('/api/medicare/afterpay/used');
    assert.equal(afterFallbackUndo.body.used, 1, 'round-trip fallback marks restore the pool');

    // Undo releases the record and it returns to the remaining list.
    const undoRes = await fetch(`${baseUrl}/api/medicare/afterpay/mark/${firstId}`, { method: 'DELETE' });
    assert.equal(undoRes.status, 200);
    assert.equal((await undoRes.json()).removed, true);
    const summaryUndo = await getJson('/api/medicare/summary');
    assert.equal(summaryUndo.body.afterpayUsed, 0);
    assert.equal(summaryUndo.body.afterpayAvailable, 21);
    assert.equal(summaryUndo.body.afterpayEligible, 10);
    const detailAfterUndo = await getJson(`/api/medicare/patients/${firstId}`);
    assert.equal(detailAfterUndo.body.afterpay_used, false);
    const defaultAfterUndo = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultAfterUndo.body.total, 21);
    assert.ok(defaultAfterUndo.body.rows.some((r) => r.patient_id === firstId));
  });

  await t.test('Request Afterpay ID: one POST picks, auto-marks used, hides from list and updates counts; exhaustion and undo', async () => {
    const requestAfterpay = () => fetch(`${baseUrl}/api/medicare/afterpay/request`, { method: 'POST' });

    const firstRes = await requestAfterpay();
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.ok(VALID_COMPLETE_IDS.has(first.patient.patient_id));
    assert.equal(first.patient.patient_id, GENERATOR_ORDER[0], 'generator picks the richest strict-eligible row first');
    assert.ok(first.patient.expiry_best_date && first.patient.medicare_number && first.patient.dob_iso && first.patient.full_name);
    assert.equal(first.patient.afterpay_used, true, 'generated record is already marked used');
    assert.equal(first.patient.afterpay_used_at, first.record.used_at);
    assert.equal(first.record.patient_id, first.patient.patient_id);
    assert.equal(first.record.medicare_number, first.patient.medicare_number);
    assert.equal(first.record.full_name, first.patient.full_name);
    assert.match(first.record.expiry_display, /^\d{2}\/\d{4}$/);
    assert.equal(first.used, 1);
    assert.equal(first.available, 20, 'available drops from 21 retained unused rows');
    assert.equal(first.eligible, 9, 'eligible counts remaining strict-first pool rows');

    const detail = await getJson(`/api/medicare/patients/${first.patient.patient_id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.afterpay_used, true);
    assert.equal(detail.body.afterpay_used_at, first.record.used_at);
    const defaultAfterOne = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultAfterOne.body.total, 20);
    assert.ok(!defaultAfterOne.body.rows.some((r) => r.patient_id === first.patient.patient_id));
    const usedAfterOne = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedAfterOne.body.used, 1);
    assert.equal(usedAfterOne.body.available, 20);
    assert.equal(usedAfterOne.body.eligible, 9);
    assert.equal(usedAfterOne.body.records[0].patient_id, first.patient.patient_id);
    const summaryOne = await getJson('/api/medicare/summary');
    assert.equal(summaryOne.body.afterpayUsed, 1);
    assert.equal(summaryOne.body.afterpayAvailable, 20);
    assert.equal(summaryOne.body.afterpayEligible, 9);

    const seen = new Set([first.patient.patient_id]);
    for (let i = 0; i < 20; i += 1) {
      const res = await requestAfterpay();
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(
        body.patient.patient_id,
        FULL_GENERATOR_ORDER[i + 1],
        'generator emits strict-first rows, then remaining retained rows, in quality order',
      );
      assert.ok(!seen.has(body.patient.patient_id), 'generator never repeats a used record');
      seen.add(body.patient.patient_id);
      assert.equal(body.patient.afterpay_used, true);
      assert.equal(body.patient.afterpay_used_at, body.record.used_at);
      assert.equal(body.used, i + 2);
      assert.equal(body.available, 19 - i);
      assert.equal(
        body.eligible,
        Math.max(0, 9 - (i + 1)),
        'eligible only counts the remaining strict-first pool',
      );
      if (i < GENERATOR_ORDER.length - 1) {
        assert.ok(VALID_COMPLETE_IDS.has(body.patient.patient_id));
      }
    }
    assert.equal(seen.size, 21, 'every retained row was emitted exactly once');

    const exhausted = await requestAfterpay();
    assert.equal(exhausted.status, 404, 'no unused retained record remains');
    const nextExhausted = await getJson('/api/medicare/afterpay/next');
    assert.equal(nextExhausted.status, 404);
    const summaryAll = await getJson('/api/medicare/summary');
    assert.equal(summaryAll.body.afterpayUsed, 21);
    assert.equal(summaryAll.body.afterpayAvailable, 0, 'every retained row is marked used');
    assert.equal(summaryAll.body.afterpayEligible, 0);
    const usedAll = await getJson('/api/medicare/afterpay/used');
    assert.equal(usedAll.body.used, 21);
    assert.equal(usedAll.body.available, 0);
    assert.equal(usedAll.body.eligible, 0);
    assert.equal(usedAll.body.records.length, 21);
    const defaultAll = await getJson('/api/medicare/patients?limit=100');
    assert.deepEqual(defaultAll.body.rows, [], 'all marked rows disappear from the remaining list');

    // Undo the first generated record: it returns to the remaining list and count.
    const undoRes = await fetch(
      `${baseUrl}/api/medicare/afterpay/mark/${encodeURIComponent(first.patient.patient_id)}`,
      { method: 'DELETE' },
    );
    assert.equal(undoRes.status, 200);
    assert.equal((await undoRes.json()).removed, true);
    const summaryUndo = await getJson('/api/medicare/summary');
    assert.equal(summaryUndo.body.afterpayUsed, 20);
    assert.equal(summaryUndo.body.afterpayAvailable, 1);
    assert.equal(summaryUndo.body.afterpayEligible, 1);
    const defaultUndo = await getJson('/api/medicare/patients?limit=100');
    assert.equal(defaultUndo.body.total, 1);
    assert.ok(defaultUndo.body.rows.some((r) => r.patient_id === first.patient.patient_id));
    const nextAfterUndo = await getJson('/api/medicare/afterpay/next');
    assert.equal(nextAfterUndo.status, 200);
    assert.equal(nextAfterUndo.body.patient_id, first.patient.patient_id);
  });
});
