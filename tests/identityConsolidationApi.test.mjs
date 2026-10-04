/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * End-to-end: spelling variants of one person consolidate into ONE profile,
 * a merged-away id still resolves, every document is sorted into a kind, and
 * rear-licence rows land on the right profile -- including a stand-alone rear
 * scan linked only by its own licence number. Real Express app, real SQLite,
 * results posted the way the DGX worker posts them, real sidecar file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'identity-consolidation-api');
const rearDir = path.join(tempDir, 'rear_licences');
fs.rmSync(tempDir, { recursive: true, force: true });
fs.mkdirSync(rearDir, { recursive: true });
const WORKER_TOKEN = 'consolidation-test-worker-token';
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
    body: JSON.stringify({ status: 'SUCCESS', rawText, engineUsed: 'consolidation-test-stub' }),
  });
  assert.equal(result.status, 201, filename);
  return documentId;
}

/** The exact-key id identityService derives for family|given|dob (before consolidation). */
const exactId = (family, given, canonicalDob) =>
  createHash('sha256').update(`${family}|${given}|${canonicalDob}`).digest('hex').slice(0, 16);

test('consolidated identities, document kinds and rear placement', async (t) => {
  let server;
  let serverModule;
  let baseUrl;
  t.before(async () => {
    serverModule = await loadServer();
    server = http.createServer(serverModule.app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    serverModule?.closeDb?.();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* Windows file lock */
    }
  });

  let licenceDoc;
  let rearOnlyDoc;
  let otherPersonDoc;

  await t.test('three spellings of one person become one profile; a different person does not join', async () => {
    licenceDoc = await ingest(
      baseUrl,
      'thomas-licence.png',
      'Licence No: 038608335\nGiven Name: THOMAS\nFamily Name: CHAI\nDOB: 07 APR 1965\nLicence Expiry: 01-11-2027\nDriver licence Victoria',
    );
    await ingest(
      baseUrl,
      'thomas-passport.png',
      'PASSPORT AUSTRALIA\nGiven Name: THOMAS BUI KIUN\nFamily Name: CHAI\nDOB: 07-04-1965\nPassport No: PA6912928\nDate of expiry 2030',
    );
    otherPersonDoc = await ingest(
      baseUrl,
      'kevin-statement.png',
      'Given Name: KEVIN\nFamily Name: CHAI\nDOB: 07-04-1965\nOpening balance 100 Closing balance 90 Statement period',
    );

    const body = await (await fetch(`${baseUrl}/api/identities`)).json();
    const chais = body.identities.filter((i) => i.familyName === 'Chai');
    assert.equal(chais.length, 2, JSON.stringify(chais.map((i) => i.fullName)));
    const thomas = chais.find((i) => i.givenNames.startsWith('Thomas'));
    assert.equal(thomas.documentCount, 2);
    assert.equal(thomas.mergedIdentityIds.length, 2);
    assert.equal(body.diagnostics.exactIdentityBuckets, 3);
    assert.equal(body.diagnostics.consolidatedIdentities, 2);
  });

  await t.test(
    'a merged-away exact id still opens the consolidated profile, with documents sorted by kind',
    async () => {
      const body = await (await fetch(`${baseUrl}/api/identities`)).json();
      const thomas = body.identities.find((i) => i.givenNames.startsWith('Thomas'));
      const mergedAway = thomas.mergedIdentityIds.find((id) => id !== thomas.identityId);
      const res = await fetch(`${baseUrl}/api/identities/${mergedAway}`);
      assert.equal(res.status, 200);
      const detail = await res.json();
      assert.equal(detail.identityId, thomas.identityId);
      const kinds = Object.fromEntries(detail.documents.map((d) => [d.document.filename, d.documentKind]));
      assert.deepEqual(kinds, { 'thomas-licence.png': 'drivers_licence', 'thomas-passport.png': 'passport' });
    },
  );

  await t.test(
    "rear rows are placed live: by document, by stale stored id, and by the rear scan's own licence number",
    async () => {
      // A rear-only scan: no name, but its OCR carries the same licence number.
      rearOnlyDoc = await ingest(baseUrl, 'rear-scan.png', 'Licence No: 038608335\nCONDITIONS NIL');
      const staleExact = exactId('chai', 'thomas bui kiun', '07041965'); // the merged-away passport bucket
      const row = (key, documentId, identityId = null) =>
        JSON.stringify({
          occurrenceKey: key,
          documentId,
          identityId,
          modelDecision: 'confirmed',
          verificationState: 'verified',
          document: `${key}.png`,
          page: 1,
          cardAsset: `cards/${key}.jpg`,
          pageAsset: `pages/${key}.jpg`,
        });
      fs.writeFileSync(
        path.join(rearDir, 'index.jsonl'),
        [
          row('by-document', licenceDoc),
          row('by-stale-id', null, staleExact),
          row('by-licence-number', rearOnlyDoc),
          row('other-person', otherPersonDoc),
          row('orphan', null, 'ffffffffffffffff'),
        ].join('\n') + '\n',
      );

      const ids = await (await fetch(`${baseUrl}/api/identities`)).json();
      const thomas = ids.identities.find((i) => i.givenNames.startsWith('Thomas'));
      const kevin = ids.identities.find((i) => i.givenNames === 'Kevin');
      const detail = await (await fetch(`${baseUrl}/api/identities/${thomas.identityId}`)).json();
      const placed = Object.fromEntries(detail.rearLicences.map((r) => [r.occurrenceKey, r.assignmentBasis]));
      assert.deepEqual(placed, {
        'by-document': 'document',
        'by-stale-id': 'stored_identity',
        'by-licence-number': 'licence_number',
      });

      const kevinDetail = await (await fetch(`${baseUrl}/api/identities/${kevin.identityId}`)).json();
      assert.deepEqual(
        kevinDetail.rearLicences.map((r) => r.occurrenceKey),
        ['other-person'],
      );

      const queue = await (await fetch(`${baseUrl}/api/unassigned/evidence?kind=rear_licence&state=unassigned`)).json();
      assert.deepEqual(
        queue.items.map((i) => i.evidenceId),
        ['rear:orphan'],
      );
    },
  );
});
