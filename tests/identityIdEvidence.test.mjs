/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * The identity-search ID-type filters and the full-detail search:
 *
 *  - `idEvidence` per identity summary: the licence chip requires BOTH sides
 *    ((front scan or licence number) AND (back scan or card number read)),
 *    passports split into Australian and overseas, and medicare / financials
 *    evidence comes from fields and filename hints.
 *  - `searchText`: one lowercase haystack per profile covering names, DOB,
 *    filenames, every extracted field value and the canonical identifier keys,
 *    so the search matches any detail featured anywhere.
 *  - the reviewer "done" sidecar service behind the exclude-done filter.
 *  - the client-side token matcher (src/utils/identitySearch.ts).
 *
 * The service is driven with stub repos mirroring tests/identityCache.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = path.join(project, 'node_modules', '.cache', 'identity-id-evidence');
fs.mkdirSync(cacheDir, { recursive: true });

const serviceOut = path.join(cacheDir, 'service.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'server/services/identityService.ts')],
  bundle: true,
  outfile: serviceOut,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { createIdentityService } = await import(pathToFileURL(serviceOut).href);

const searchOut = path.join(cacheDir, 'search.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'src/utils/identitySearch.ts')],
  bundle: true,
  outfile: searchOut,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { matchesIdentitySearch } = await import(pathToFileURL(searchOut).href);

const reviewOut = path.join(cacheDir, 'review.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'server/services/identityReviewService.ts')],
  bundle: true,
  outfile: reviewOut,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { createIdentityReviewService } = await import(pathToFileURL(reviewOut).href);

// Display names as the fields table stores them (resolved from the catalogue
// inside the service; the stub rows must use the same strings).
const F = {
  given: 'Given Names / First Name',
  family: 'Family Name / Surname',
  dob: 'Date of Birth (DOB)',
  licence: 'Driver’s Licence Details',
  passport: 'Passport / Travel Document',
  medicare: 'Medicare Number',
  residency: 'Residency / Citizenship Status',
  bsb: 'Bank State Branch (BSB)',
};

function doc(id, filename, rows) {
  const fields = Object.entries(rows).map(([name, value]) => ({
    field_name: name,
    field_value: value,
    corrected_value: null,
  }));
  return {
    row: { id, filename, mime_type: 'application/pdf', status: 'extracted', uploaded_at: '2026-01-01T00:00:00Z' },
    fields,
  };
}

function makeService(docs) {
  const documentRepo = { getAll: () => docs.map((d) => d.row) };
  const extractionRepo = {
    getLatestSnapshot: () => {
      const m = new Map();
      for (const d of docs)
        m.set(d.row.id, { extraction: { id: `ext-${d.row.id}`, document_id: d.row.id }, fields: d.fields });
      return m;
    },
    getAllFieldRowsForDocumentIds: (documentIds) => {
      const m = new Map();
      for (const id of documentIds) m.set(id, docs.find((d) => d.row.id === id)?.fields ?? []);
      return m;
    },
    getExtractionsByDocument: (documentId) => [{ id: `ext-${documentId}`, document_id: documentId }],
    getFields: () => [],
    getFullResult: () => null,
  };
  const headshotService = { photosForDocument: () => [], photosForIdentity: () => [] };
  return createIdentityService(documentRepo, extractionRepo, headshotService);
}

function singleIdentity(docs) {
  const list = makeService(docs).listIdentities();
  assert.equal(
    list.length,
    1,
    `expected one identity, got ${list.length}: ${JSON.stringify(list.map((i) => i.fullName))}`,
  );
  return list[0];
}

function johnDoeDocs(overrides = []) {
  return [
    doc('doc-licence', 'john-doe-licence-front.png', {
      [F.given]: 'John',
      [F.family]: 'Doe',
      [F.dob]: '14/08/1988',
      [F.licence]: '038608335',
    }),
    ...overrides,
  ];
}

test('licence chip needs BOTH sides: front evidence alone does not match', () => {
  const identity = singleIdentity(johnDoeDocs());
  assert.equal(
    identity.idEvidence.licenceFrontOrNumber,
    true,
    'front scan with a licence number evidences the front side',
  );
  assert.equal(identity.idEvidence.licenceBackOrCard, false, 'no rear card and no card number read');
  assert.equal(
    identity.idEvidence.licenceFrontOrNumber && identity.idEvidence.licenceBackOrCard,
    false,
    'the licence filter must NOT match front-only evidence',
  );
});

test('a placed rear card is the licence back evidence and completes the licence chip', () => {
  const service = makeService(johnDoeDocs());
  const root = service.listIdentities()[0].identityId;
  const rears = [
    {
      occurrenceKey: 'rear-1',
      documentId: null,
      identityId: root,
      assignmentState: 'assigned',
      verificationState: 'verified',
      document: 'rear.png',
      page: 1,
      part: '',
      cardUrl: '/u',
      pageUrl: '/p',
      cardAsset: 'a',
      pageAsset: 'b',
      bbox: [],
      modelDecision: 'confirmed',
      modelConfidence: null,
    },
  ];
  const identity = service.listIdentitiesAndUnassigned(200, 0, rears).identities[0];
  assert.equal(identity.idEvidence.licenceBackOrCard, true, 'a rear card placed on the profile is the back scan');
  assert.equal(identity.idEvidence.licenceFrontOrNumber, true);
  assert.equal(
    identity.idEvidence.licenceFrontOrNumber && identity.idEvidence.licenceBackOrCard,
    true,
    'licence chip now matches',
  );
});

test('CHN-prefixed passport with CHINA residency is overseas, not Australian', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-passport', 'passport-scan.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.passport]: 'CHN EH9692611',
        [F.residency]: 'CHINA',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.passportIntl, true);
  assert.equal(identity.idEvidence.passportAus, false);
});

test('AUS-prefixed passport is Australian only', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-passport', 'passport-scan.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.passport]: 'AUS PB23377202',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.passportAus, true);
  assert.equal(identity.idEvidence.passportIntl, false);
});

test('a bare passport number with no origin signal reads as overseas', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-passport', 'passport-scan.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.passport]: 'E9628011',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.passportIntl, true, 'unconfirmed-origin passports default to the overseas bucket');
  assert.equal(identity.idEvidence.passportAus, false);
});

test('Australian citizenship evidence flips a bare passport to AUS', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-passport', 'passport-scan.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.passport]: 'E9628011',
        [F.residency]: 'Australian citizen',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.passportAus, true);
  assert.equal(identity.idEvidence.passportIntl, false);
});

test('permanent residency keeps the overseas passport verdict', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-passport', 'passport-scan.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.passport]: 'E9628011',
        [F.residency]: 'Permanent resident',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.passportIntl, true);
  assert.equal(identity.idEvidence.passportAus, false);
});

test('medicare and financial evidence come from fields and filenames', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-medicare', 'medicare-card.jpg', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.medicare]: '2903 44066 8',
      }),
      doc('doc-statement', 'Westpac Account statement.pdf', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.bsb]: '083-004',
      }),
    ]),
  );
  assert.equal(identity.idEvidence.medicare, true, 'medicare number field');
  assert.equal(identity.idEvidence.financials, true, 'BSB field + statement filename');
});

test('a licence filename alone evidences the front side, front-named only', () => {
  const identity = singleIdentity([
    doc('doc-lic', 'John Doe licence front scan.jpg', { [F.given]: 'John', [F.family]: 'Doe', [F.dob]: '14/08/1988' }),
  ]);
  assert.equal(identity.idEvidence.licenceFrontOrNumber, true, 'licence-named scan hints the kind without a number');
  assert.equal(identity.idEvidence.licenceBackOrCard, false, 'a front-named scan is not back evidence');
});

test('a rear/back-named licence scan is the back-side evidence', () => {
  const identity = singleIdentity(
    johnDoeDocs([doc('doc-lic-back', 'DL Back.jpg', { [F.given]: 'John', [F.family]: 'Doe', [F.dob]: '14/08/1988' })]),
  );
  assert.equal(
    identity.idEvidence.licenceBackOrCard,
    true,
    'the back scan completes the licence chip without a sidecar',
  );
  assert.equal(identity.idEvidence.licenceFrontOrNumber, true);
  assert.equal(identity.idEvidence.licenceFrontOrNumber && identity.idEvidence.licenceBackOrCard, true);
});

test('searchText covers names, fields, filenames and identifier keys', () => {
  const identity = singleIdentity(
    johnDoeDocs([
      doc('doc-statement', 'Westpac Account statement.pdf', {
        [F.given]: 'John',
        [F.family]: 'Doe',
        [F.dob]: '14/08/1988',
        [F.bsb]: '083-004',
      }),
    ]),
  );
  const haystack = identity.searchText;
  assert.ok(haystack.includes('john'), 'given name');
  assert.ok(haystack.includes('doe'), 'family name');
  assert.ok(haystack.includes('14/08/1988'), 'raw DOB');
  assert.ok(haystack.includes('083-004'), 'field value');
  assert.ok(haystack.includes('westpac account statement.pdf'), 'filename');
  assert.ok(haystack.includes('038608335'), 'licence value');
  assert.ok(haystack.includes('38608335'), 'bare licence key (leading zeros collapsed)');
});

test('review service: mark, alias resolution, persistence and clear', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocrdocs-review-'));
  const file = path.join(dir, 'identity_review_states.json');
  const service = createIdentityReviewService(file);

  assert.equal(service.isDoneFor(['id-1']), false, 'nothing marked initially');
  assert.equal(service.doneCount(), 0);

  service.markDone('id-1', true);
  assert.equal(service.isDoneFor(['id-1']), true);
  assert.equal(service.isDoneFor(['id-2', 'id-1']), true, 'any id in the merged list being marked counts');
  assert.equal(service.isDoneFor(['id-2']), false);
  assert.equal(service.doneCount(), 1);

  // A fresh instance reads the same sidecar from disk (persistence).
  const reloaded = createIdentityReviewService(file);
  assert.equal(reloaded.isDoneFor(['id-1']), true);

  reloaded.markDone('id-1', false);
  assert.equal(createIdentityReviewService(file).isDoneFor(['id-1']), false, 'clearing persists too');
  assert.equal(service.doneCount(), 0, 'the live cache also sees the clear');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('identity search matcher: every token must match, case-insensitively', () => {
  const identity = {
    identityId: 'x',
    fullName: 'John Doe',
    dob: '14/08/1988',
    searchText: 'john doe 14/08/1988 038608335 38608335 melbourne vic',
  };
  assert.equal(matchesIdentitySearch(identity, ''), true, 'empty query matches everything');
  assert.equal(matchesIdentitySearch(identity, 'john'), true);
  assert.equal(matchesIdentitySearch(identity, 'JOHN doe'), true, 'case-insensitive multi-token');
  assert.equal(matchesIdentitySearch(identity, 'john melbourne'), true, 'tokens may hit different details');
  assert.equal(matchesIdentitySearch(identity, '038608335'), true, 'licence number');
  assert.equal(matchesIdentitySearch(identity, '038608335 melbourne'), true);
  assert.equal(matchesIdentitySearch(identity, 'john sydney'), false, 'one unmatched token rejects the identity');
});

test('identity search matcher falls back to name+dob when searchText is missing', () => {
  const identity = { identityId: 'x', fullName: 'Jane Smith', dob: '03/11/1979' };
  assert.equal(matchesIdentitySearch(identity, 'jane 03/11/1979'), true);
  assert.equal(matchesIdentitySearch(identity, 'jane melbourne'), false);
});
