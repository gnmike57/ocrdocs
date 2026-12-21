/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Rear-licence linking upgrade: a rear card links to its front licence /
 * profile by the expiry printed on the back — the full date AND the big
 * `MM-YY` month/year mark (e.g. `03-99`) — and by evidence read from the rear
 * card itself (sidecar `extractedFields`). All fixtures are synthetic; the
 * same real Express app, real SQLite and real sidecar file are used as in
 * identityConsolidationApi.test.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'rear-linking-api');
const rearDir = path.join(tempDir, 'rear_licences');
fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
fs.mkdirSync(rearDir, { recursive: true });
const WORKER_TOKEN = 'rear-linking-test-worker-token';
const auth = { Authorization: `Bearer ${WORKER_TOKEN}` };

async function loadServer() {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = path.join(tempDir, 'app.db');
  process.env.STORAGE_ROOT = path.join(tempDir, 'storage');
  process.env.DGX_WORKER_TOKEN = WORKER_TOKEN;
  process.env.OCRDOCS_REAR_LICENCES_DIR = rearDir;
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

async function loadRearEvidenceModule() {
  const outfile = path.join(tempDir, 'rearLicenceEvidence.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server', 'services', 'rearLicenceEvidence.ts')],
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

async function ingest(baseUrl, filename, rawText) {
  const form = new FormData();
  form.append('file', new Blob([`png-${filename}`], { type: 'image/png' }), filename);
  const upload = await fetch(`${baseUrl}/api/documents`, { method: 'POST', body: form });
  assert.equal(upload.status, 202, filename);
  const documentId = (await upload.json()).document.id;
  const claim = await (await fetch(`${baseUrl}/api/jobs/claim`, { headers: auth })).json();
  assert.equal(claim.document.id, documentId);
  const result = await fetch(`${baseUrl}/api/jobs/${claim.job.id}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ status: 'SUCCESS', rawText, engineUsed: 'rear-linking-test-stub' }),
  });
  assert.equal(result.status, 201, filename);
  return documentId;
}

test('rear licence evidence parsers normalise expiry and the big MM-YY mark', async () => {
  const { parseFullDate, parseMonthYear, normaliseRearEvidence } = await loadRearEvidenceModule();
  assert.equal(parseFullDate('03-03-1999'), '19990303');
  assert.equal(parseFullDate('03/03/1999'), '19990303');
  assert.equal(parseFullDate('03 APR 1999'), '19990403');
  assert.equal(parseFullDate('1999-03-03'), '19990303');
  assert.equal(parseFullDate('19990303'), '19990303');
  assert.equal(parseFullDate('31-02-1999'), '');
  assert.equal(parseFullDate('not a date'), '');
  assert.deepEqual(parseMonthYear('03-99'), { month: 3, year: 1999 });
  assert.deepEqual(parseMonthYear('03/1999'), { month: 3, year: 1999 });
  assert.deepEqual(parseMonthYear('MAR-1999'), { month: 3, year: 1999 });
  assert.equal(parseMonthYear('13-99'), null);
  // Sidecar shape from scripts/backfill_rear_evidence.py (compact YYYYMMDD).
  const ev = normaliseRearEvidence({ expiryFull: '19990303' });
  assert.equal(ev.expiryFull, '19990303');
  // A month/year as the only evidence keeps both parts; an invalid month is dropped.
  assert.deepEqual(normaliseRearEvidence({ expiryMonth: 3, expiryYear: 1999 }), {
    expiryMonth: 3,
    expiryYear: 1999,
  });
  assert.equal(normaliseRearEvidence({ expiryMonth: 13, expiryYear: 1999 }), undefined);
  // `03-99` in expiryFull is read as the month/year mark, not a full date.
  assert.deepEqual(normaliseRearEvidence({ expiryFull: '03-99' }), { expiryMonth: 3, expiryYear: 1999 });
});

test('rear licences link by expiry date, expiry month/year (MM-YY), evidence and name corroboration', async (t) => {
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

  // Front licences (synthetic people).
  await ingest(
    baseUrl,
    'a-front.png',
    'Licence No: 11111111\nGiven Name: AARON\nFamily Name: ALPHA\nDOB: 12-08-1980\nLicence Expiry: 03-03-1999',
  );
  await ingest(
    baseUrl,
    'b-front.png',
    [
      'Licence No: 22222222',
      'Given Name: BELLA',
      'Family Name: BRAVO',
      'DOB: 14-09-1981',
      'Licence Expiry: 05-02-2001',
      'Residential Address: 12 Fixture Street, Testville VIC 3000',
      'Occupation: Fixture Engineer',
      'Employer Name: Fixture Labs Pty Ltd',
      'Employment Status: Full-time',
    ].join('\n'),
  );
  await ingest(
    baseUrl,
    'c-front.png',
    'Licence No: 33333333\nGiven Name: CARA\nFamily Name: CHARLIE\nDOB: 22-10-1982\nLicence Expiry: 20-03-1999',
  );
  await ingest(
    baseUrl,
    'd-front.png',
    'Licence No: 44444444\nGiven Name: DAN\nFamily Name: DELTA\nDOB: 05-11-1983\nLicence Expiry: 01-11-2027',
  );
  await ingest(
    baseUrl,
    'e-front.png',
    'Licence No: 55555555\nGiven Name: ERIN\nFamily Name: ECHO\nDOB: 07 APR 1965\nLicence Expiry: 09-09-2030',
  );
  await ingest(
    baseUrl,
    'f-front.png',
    'Licence No: 66666666\nGiven Name: FINN\nFamily Name: FOXTROT\nDOB: 16-01-1978\nLicence Expiry: 04-07-2029',
  );
  await ingest(
    baseUrl,
    'z-front.png',
    'Licence No: 77777777\nGiven Name: ZARA\nFamily Name: ZULU\nDOB: 03-05-1975\nLicence Expiry: 06-08-2028',
  );

  // Rear pages with NO useful OCR of their own: every placement below must
  // come from the rear card evidence (sidecar extractedFields).
  const rear = {};
  const rearNames = [
    'rear-bravo-monthyear',
    'rear-shared-month-name',
    'rear-shared-month-noname',
    'rear-delta-full',
    'rear-echo-review-full',
    'rear-foxtrot-override',
    'rear-echo-dob-monthyear',
  ];
  for (const name of rearNames) rear[name] = await ingest(baseUrl, `${name}.png`, 'CONDITIONS NIL\nCARD BACK');
  // Name-only: a rear page whose OCR carries family + given but no DOB, so the
  // page itself is unassigned; the matcher sees only the names.
  const nameOnlyDoc = await ingest(baseUrl, 'rear-nameonly.png', 'Given Name: ZARA\nFamily Name: ZULU\nCONDITIONS NIL');

  const row = (key, documentId, extractedFields, verificationState = 'verified') =>
    JSON.stringify({
      occurrenceKey: key,
      documentId,
      identityId: null,
      modelDecision: verificationState === 'verified' ? 'confirmed' : 'review',
      verificationState,
      document: `${key}.png`,
      page: 1,
      cardAsset: `cards/${key}.jpg`,
      pageAsset: `pages/${key}.jpg`,
      ...(extractedFields ? { extractedFields } : {}),
    });

  fs.writeFileSync(
    path.join(rearDir, 'index.jsonl'),
    [
      // Unique month/year: only Bravo's front expires 02-2001 (05-02-2001).
      row('rear-bravo-monthyear', rear['rear-bravo-monthyear'], {
        expiryMonth: 2,
        expiryYear: 2001,
        cardNumber: 'P1234567',
      }),
      // Shared month/year 03-1999 (Alpha 03-03-1999, Charlie 20-03-1999); the
      // rear's family name reduces to Charlie only.
      row('rear-shared-month-name', rear['rear-shared-month-name'], {
        expiryMonth: 3,
        expiryYear: 1999,
        familyName: 'CHARLIE',
      }),
      // Same shared month/year with NO name: ambiguous -> must stay unassigned.
      row('rear-shared-month-noname', rear['rear-shared-month-noname'], { expiryMonth: 3, expiryYear: 1999 }),
      // Full expiry date unique to Delta.
      row('rear-delta-full', rear['rear-delta-full'], { expiryFull: '01-11-2027' }),
      // needs_review row with a STRONG unique full expiry -> placed.
      row('rear-echo-review-full', rear['rear-echo-review-full'], { expiryFull: '09/09/2030' }, 'needs_review'),
      // Page OCR (if any) would contradict; the card evidence wins -> Foxtrot.
      row('rear-foxtrot-override', rear['rear-foxtrot-override'], { expiryFull: '04-07-2029' }),
      // Rear DOB in a different day, same birth month/year as Echo (April 1965).
      row('rear-echo-dob-monthyear', rear['rear-echo-dob-monthyear'], { dob: '1965-04-15' }),
      // Name-only match: must be demoted to needs_review with a hint, not placed.
      row('rear-nameonly', nameOnlyDoc, null),
    ].join('\n') + '\n',
  );

  const ids = await (await fetch(`${baseUrl}/api/identities`)).json();
  const byFamily = Object.fromEntries(ids.identities.map((i) => [i.familyName, i]));
  for (const family of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Zulu']) {
    assert.ok(byFamily[family], `profile ${family} exists`);
  }

  const detailFor = async (family) => (await fetch(`${baseUrl}/api/identities/${byFamily[family].identityId}`)).json();
  const basisOf = (detail) => Object.fromEntries(detail.rearLicences.map((r) => [r.occurrenceKey, r.assignmentBasis]));

  const bravo = await detailFor('Bravo');
  assert.equal(basisOf(bravo)['rear-bravo-monthyear'], 'expiry_month_year');
  const bravoRow = bravo.rearLicences.find((r) => r.occurrenceKey === 'rear-bravo-monthyear');
  assert.deepEqual(bravoRow.assignmentEvidence, ['expiryMonthYear']);
  // The rear evidence cardNumber is promoted into keyIdentifiers with the
  // rear crop as its source preview, and the card-read flag lights up.
  const bravoCard = bravo.keyIdentifiers.find(
    (k) => k.kind === 'licence_card' && k.canonical === 'P1234567',
  );
  assert.ok(bravoCard, 'licence_card key identifier should be promoted from rear evidence');
  assert.equal(bravoCard.tier, 'single_source');
  assert.equal(bravoCard.sources[0].previewUrl, '/rear-licences/assets/cards/rear-bravo-monthyear.jpg');
  assert.equal(bravoCard.sources[0].previewLabel, 'Rear licence card crop');
  assert.equal(bravo.licencesRead.card, true);
  // Tier 1 address and Tier 2 employment summaries are computed server-side.
  assert.equal(bravo.currentAddress?.value, '12 Fixture Street, Testville VIC 3000');
  assert.equal(bravo.currentAddress?.sourceField, 'Residential Address');
  assert.equal(bravo.employment?.jobTitle, 'Fixture Engineer');
  assert.equal(bravo.employment?.company, 'Fixture Labs Pty Ltd');
  assert.equal(bravo.employment?.employmentStatus, 'Full-time');

  const charlie = await detailFor('Charlie');
  assert.equal(basisOf(charlie)['rear-shared-month-name'], 'expiry_month_year_and_name');
  assert.deepEqual(
    charlie.rearLicences.find((r) => r.occurrenceKey === 'rear-shared-month-name').assignmentEvidence,
    ['expiryMonthYear', 'familyName'],
  );
  // The shared-month rear without a name must not be placed on Charlie (or Alpha).
  assert.equal(basisOf(charlie)['rear-shared-month-noname'], undefined);
  const alpha = await detailFor('Alpha');
  assert.equal(basisOf(alpha)['rear-shared-month-noname'], undefined);

  const delta = await detailFor('Delta');
  assert.equal(basisOf(delta)['rear-delta-full'], 'expiry_date');
  assert.deepEqual(delta.rearLicences.find((r) => r.occurrenceKey === 'rear-delta-full').assignmentEvidence, ['expiryFull']);

  const echo = await detailFor('Echo');
  assert.equal(basisOf(echo)['rear-echo-review-full'], 'expiry_date');
  assert.equal(basisOf(echo)['rear-echo-dob-monthyear'], 'dob_month_year');
  const echoReview = echo.rearLicences.find((r) => r.occurrenceKey === 'rear-echo-review-full');
  assert.equal(echoReview.assignmentEvidence.includes('expiryFull'), true);

  const foxtrot = await detailFor('Foxtrot');
  assert.equal(basisOf(foxtrot)['rear-foxtrot-override'], 'expiry_date');

  const zulu = await detailFor('Zulu');
  assert.equal(zulu.rearLicences.length, 0, 'name-only rear must NOT be attached to the profile');

  const queue = await (
    await fetch(`${baseUrl}/api/unassigned/evidence?kind=rear_licence&state=all&limit=200`)
  ).json();
  const items = Object.fromEntries(queue.items.map((i) => [i.evidenceId, i]));

  // Ambiguous shared month/year with no name stays unassigned.
  const ambiguous = items['rear:rear-shared-month-noname'];
  assert.ok(ambiguous);
  assert.equal(ambiguous.assignmentState, 'unassigned');
  assert.equal(ambiguous.assignmentBasis, null);
  assert.equal(ambiguous.assignmentReason, 'no_unique_match');

  // Demoted name-only row goes to review with a hint; never placed.
  const demoted = items['rear:rear-nameonly'];
  assert.ok(demoted);
  assert.equal(demoted.assignmentState, 'needs_review');
  assert.equal(demoted.assignmentBasis, 'name_only');
  assert.equal(demoted.assignmentReason, 'name_only_uncorroborated');
  assert.deepEqual(demoted.assignmentHints, [byFamily['Zulu'].identityId]);

  // Idempotency: a second read yields the same placements.
  const again = await (await fetch(`${baseUrl}/api/identities/${byFamily['Bravo'].identityId}`)).json();
  assert.equal(basisOf(again)['rear-bravo-monthyear'], 'expiry_month_year');
});
