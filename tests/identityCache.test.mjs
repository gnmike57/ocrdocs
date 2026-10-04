/**
 * Derived-group snapshot cache, pinned against the two measured defects:
 *
 *  1. listIdentities() built the whole document-grouping snapshot TWICE per
 *     call (once for summaries, once for the licence/card flags) -- on the
 *     14k-document queue DB each build scans every document's latest
 *     extraction. One call must trigger exactly ONE build.
 *  2. Nothing was cached: every read endpoint (list, detail, near-duplicate
 *     check, CSV export, rear-licence queue) rebuilt the same snapshot, so
 *     the /api/identities page took seconds per request. One build must serve
 *     every reader until the cache is invalidated, and invalidation (the call
 *     the server makes after any successful mutating request) must produce a
 *     fresh build -- never a stale one.
 *
 * The service is driven with instrumented stub repos: every documentRepo.getAll()
 * call is counted (buildGroups issues exactly one per build via
 * extractionRepo.getLatestSnapshot), which makes each measurable contract above
 * directly observable without timing assertions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(project, 'node_modules', '.cache', 'identity-cache', 'ic.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'server/services/identityService.ts')],
  bundle: true,
  outfile: out,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { createIdentityService } = await import(pathToFileURL(out).href);

const DOCS = [
  {
    id: 'doc-a',
    filename: 'a.pdf',
    mime_type: 'application/pdf',
    status: 'extracted',
    uploaded_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-b',
    filename: 'b.pdf',
    mime_type: 'application/pdf',
    status: 'extracted',
    uploaded_at: '2026-01-02T00:00:00Z',
  },
];
const FIELD_ROWS = [
  { field_name: 'Given Names / First Name', field_value: 'John', corrected_value: null },
  { field_name: 'Family Name / Surname', field_value: 'Doe', corrected_value: null },
  { field_name: 'Date of Birth (DOB)', field_value: '14/08/1988', corrected_value: null },
];

function makeService() {
  let getAllCalls = 0;
  const documentRepo = {
    getAll: () => {
      getAllCalls += 1;
      return DOCS;
    },
  };
  const extractionRepo = {
    getLatestSnapshot: (fieldNames) => {
      const fields = () => fieldNames.map((name) => FIELD_ROWS.find((r) => r.field_name === name)).filter(Boolean);
      const m = new Map();
      for (const d of DOCS) m.set(d.id, { extraction: { id: `ext-${d.id}`, document_id: d.id }, fields: fields() });
      return m;
    },
    getAllFieldRowsForDocumentIds: (documentIds) => {
      const m = new Map();
      for (const id of documentIds) m.set(id, FIELD_ROWS);
      return m;
    },
    getExtractionsByDocument: (documentId) => [{ id: `ext-${documentId}`, document_id: documentId }],
    getFields: () => FIELD_ROWS,
    getFullResult: () => null,
  };
  const headshotService = {
    photosForDocument: () => [],
    photosForIdentity: () => [],
  };
  return {
    service: createIdentityService(documentRepo, extractionRepo, headshotService),
    stats: () => ({ getAllCalls }),
  };
}

test('listIdentities builds the snapshot exactly once (groups AND flags share the build)', () => {
  const { service, stats } = makeService();
  const list = service.listIdentities();
  assert.equal(list.length, 1);
  assert.equal(list[0].documentCount, 2);
  assert.equal(
    stats().getAllCalls,
    1,
    `expected 1 document scan per listIdentities() call, got ${stats().getAllCalls}`,
  );
});

test('repeated reads reuse the cached snapshot until invalidation', () => {
  const { service, stats } = makeService();
  service.listIdentities();
  service.listIdentities();
  service.getIdentityDetail(service.listIdentities()[0].identityId);
  service.listUnassigned();
  assert.equal(stats().getAllCalls, 1, `every cached read must reuse the one build, got ${stats().getAllCalls} scans`);

  service.invalidateGroups();
  service.listIdentities();
  assert.equal(stats().getAllCalls, 2, 'invalidateGroups must force exactly one rebuild on the next read');
});

test('different readers (list + detail + unassigned) share one consistent snapshot', () => {
  const { service } = makeService();
  const summary = service.listIdentities()[0];
  const detail = service.getIdentityDetail(summary.identityId);
  assert.ok(detail, 'detail must resolve the identity the list produced');
  assert.equal(detail.documents.length, 2);
  assert.deepEqual(
    detail.documents.map((d) => d.document.id).sort(),
    ['doc-a', 'doc-b'],
    'detail and list must agree on the documents, from the same snapshot',
  );
});

test('field catalogue pins the ids the service derives display names from', async () => {
  const modulePath = path.join(project, 'node_modules', '.cache', 'identity-cache', 'bankFields.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'src/data/bankFields.ts')],
    bundle: true,
    outfile: modulePath,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
  });
  const { BANK_FIELD_DEFINITIONS, CORE_IDENTIFIER_DEFINITIONS } = await import(pathToFileURL(modulePath).href);
  const ids = new Set([...BANK_FIELD_DEFINITIONS, ...CORE_IDENTIFIER_DEFINITIONS].map((d) => d.id));
  // identityService resolves these ids to display names at module load and
  // throws if one is missing; pin the set the module depends on.
  for (const id of [
    'given_names',
    'family_name',
    'date_of_birth',
    'drivers_licence',
    'licence_expiry',
    'residential_address',
    'passport_details',
    'credit_score',
  ]) {
    assert.ok(ids.has(id), `field catalogue must retain "${id}" (identityService depends on it)`);
  }
});
