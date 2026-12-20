/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Server-persisted automatic identifier bboxes:
 *   - migration creates `identifier_bboxes`; a row keyed by
 *     (document_id, identifier_kind, canonical_value) is exposed on each
 *     KeyIdentifier source as normalized `bbox` + `bboxSource`;
 *   - invalid/out-of-bounds boxes are rejected (never exposed);
 *   - CompareLightbox helpers use the server bbox as default crop region, let a
 *     stored client override win, and restore the server default when cleared.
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
const tempDir = path.join(project, 'node_modules', '.cache', 'identifier-bbox-api');
fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
fs.mkdirSync(tempDir, { recursive: true });
const WORKER_TOKEN = 'identifier-bbox-test-worker-token';
const auth = { Authorization: `Bearer ${WORKER_TOKEN}` };

async function bundle(entry, outfile, extra = {}) {
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
    ...extra,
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
  const result = await fetch(`${baseUrl}/api/jobs/${claim.job.id}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ status: 'SUCCESS', rawText, engineUsed: 'identifier-bbox-test-stub' }),
  });
  assert.equal(result.status, 201, filename);
  return documentId;
}

test('identifier bbox service validation rejects out-of-bounds boxes', async () => {
  const mod = await bundle(
    path.join(project, 'server', 'services', 'identifierBboxService.ts'),
    path.join(tempDir, 'identifierBboxService.mjs'),
  );
  const ok = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
  assert.deepEqual(mod.sanitizeIdentifierBBox(ok), ok);
  assert.equal(mod.sanitizeIdentifierBBox({ ...ok, x: 0.9, w: 0.5 }), null);
  assert.equal(mod.sanitizeIdentifierBBox({ ...ok, y: -0.01 }), null);
  assert.equal(mod.sanitizeIdentifierBBox({ ...ok, w: 0 }), null);
  assert.equal(mod.sanitizeIdentifierBBox({ ...ok, h: NaN }), null);
  assert.equal(mod.sanitizeIdentifierBBox(null), null);
});

test('CompareLightbox uses server bbox as default crop, client override wins, reset restores it', async () => {
  const mod = await bundle(
    path.join(project, 'src', 'components', 'identity', 'CompareLightbox.tsx'),
    path.join(tempDir, 'CompareLightbox.mjs'),
  );
  const store = new Map();
  const priorWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
  try {
    const serverBox = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
    // No saved override -> server automatic bbox is the default crop region.
    assert.deepEqual(mod.loadCropBBox('doc-bbox-1', 'licence', serverBox), serverBox);
    assert.equal(mod.readSavedCropBBox('doc-bbox-1', 'licence'), null);
    // Saved client override wins over the server default.
    const override = { x: 0.25, y: 0.3, w: 0.2, h: 0.08 };
    mod.saveCropBBox('doc-bbox-1', 'licence', override);
    assert.deepEqual(mod.readSavedCropBBox('doc-bbox-1', 'licence'), override);
    assert.deepEqual(mod.loadCropBBox('doc-bbox-1', 'licence', serverBox), override);
    // Clearing restores the server automatic bbox; without one, the centred default.
    mod.clearCropBBox('doc-bbox-1', 'licence');
    assert.deepEqual(mod.loadCropBBox('doc-bbox-1', 'licence', serverBox), serverBox);
    assert.deepEqual(mod.loadCropBBox('doc-bbox-1', 'licence'), mod.DEFAULT_CROP_BBOX);
    // Malformed fallback never breaks: falls back to the centred default.
    assert.deepEqual(mod.loadCropBBox('doc-bbox-1', 'licence', null), mod.DEFAULT_CROP_BBOX);
  } finally {
    globalThis.window = priorWindow;
  }
});

test('identity detail exposes server-persisted identifier bbox and ignores invalid boxes', async (t) => {
  let server;
  let serverModule;
  let baseUrl;
  const emptyMedicare = path.join(tempDir, 'medicare_empty.json');
  fs.writeFileSync(emptyMedicare, '[]');
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    serverModule?.closeDb?.();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows file lock */
    }
  });

  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = path.join(tempDir, 'app.db');
  process.env.STORAGE_ROOT = path.join(tempDir, 'storage');
  process.env.DGX_WORKER_TOKEN = WORKER_TOKEN;
  process.env.OCRDOCS_REAR_LICENCES_DIR = path.join(tempDir, 'rear_licences');
  process.env.MEDICARE_INDEX_PATH = emptyMedicare;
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
  serverModule = await import(pathToFileURL(outfile).href);
  server = http.createServer(serverModule.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const docId = await ingest(
    baseUrl,
    'bbox-licence.png',
    'Licence No: 11111111\nGiven Name: AARON\nFamily Name: ALPHA\nDOB: 12-08-1980\nLicence Expiry: 03-03-1999',
  );
  const ids = await (await fetch(`${baseUrl}/api/identities`)).json();
  const alpha = ids.identities.find((i) => i.familyName === 'Alpha');
  assert.ok(alpha, 'profile exists');
  const detail0 = await (await fetch(`${baseUrl}/api/identities/${alpha.identityId}`)).json();
  const licence0 = detail0.keyIdentifiers.find((k) => k.kind === 'licence');
  assert.ok(licence0, 'licence identifier promoted');
  assert.equal(licence0.sources[0].documentId, docId);
  assert.equal(licence0.sources[0].bbox, undefined, 'no bbox before the auto pass writes one');

  // The migration must have created identifier_bboxes; insert a valid auto bbox.
  const db = new Database(process.env.DATABASE_PATH);
  const cols = db.prepare("PRAGMA table_info(identifier_bboxes)").all().map((c) => c.name);
  assert.ok(cols.includes('canonical_value') && cols.includes('source'));
  db.prepare(
    `INSERT OR REPLACE INTO identifier_bboxes
       (document_id, identifier_kind, canonical_value, x, y, w, h, source, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(docId, 'licence', licence0.canonical, 0.12, 0.34, 0.25, 0.06, 'auto-tesseract', 93.5);
  db.close();

  const detail1 = await (await fetch(`${baseUrl}/api/identities/${alpha.identityId}`)).json();
  const licence1 = detail1.keyIdentifiers.find((k) => k.kind === 'licence');
  assert.deepEqual(licence1.sources[0].bbox, { x: 0.12, y: 0.34, w: 0.25, h: 0.06 });
  assert.equal(licence1.sources[0].bboxSource, 'auto-tesseract');

  // An out-of-bounds persisted box is rejected by the service, never exposed.
  const db2 = new Database(process.env.DATABASE_PATH);
  db2.prepare(
    `UPDATE identifier_bboxes SET x = 0.9, w = 0.5 WHERE document_id = ? AND identifier_kind = 'licence'`,
  ).run(docId);
  db2.close();
  const detail2 = await (await fetch(`${baseUrl}/api/identities/${alpha.identityId}`)).json();
  const licence2 = detail2.keyIdentifiers.find((k) => k.kind === 'licence');
  assert.equal(licence2.sources[0].bbox, undefined);
  assert.equal(licence2.sources[0].bboxSource, undefined);
});
