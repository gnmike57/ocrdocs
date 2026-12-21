/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Headshot index per-crop identityId support (used by evidence adjudication)
 * while keeping legacy record-level identityId rows working unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'headshot-service-tests');

test('headshotService: per-face identityId overrides record-level value and keeps legacy rows working', async () => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true });
  const outfile = path.join(tempDir, 'headshotService.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server', 'services', 'headshotService.ts')],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
  });
  const { createHeadshotService } = await import(pathToFileURL(outfile).href);
  const root = path.join(tempDir, 'headshots');
  fs.mkdirSync(root, { recursive: true });
  const records = [
    {
      docId: 'doc-1',
      identityId: null,
      subdir: 'mixed',
      doc: 'one.pdf',
      page: 1,
      source: 'one.pdf',
      headshots: [
        { crop: 'a.jpg', relPath: 'mixed/a.jpg', bbox: [0, 0, 10, 10], verified: true, identityId: 'profile-a' },
        { crop: 'b.jpg', relPath: 'mixed/b.jpg', bbox: [1, 1, 10, 10], verified: true },
      ],
    },
    {
      docId: 'doc-2',
      identityId: 'legacy-profile',
      subdir: 'old',
      doc: 'two.pdf',
      page: 1,
      source: 'two.pdf',
      headshots: [{ crop: 'c.jpg', relPath: 'old/c.jpg', bbox: [0, 0, 10, 10], verified: true }],
    },
  ];
  fs.writeFileSync(path.join(root, 'index.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const svc = createHeadshotService(root);
  const photos = svc.allPhotos();
  const byCrop = Object.fromEntries(photos.map((p) => [p.crop, p]));
  assert.equal(byCrop['a.jpg'].identityId, 'profile-a');
  assert.equal(byCrop['a.jpg'].assignmentState, 'assigned');
  assert.equal(byCrop['b.jpg'].identityId, null);
  assert.equal(byCrop['b.jpg'].assignmentState, 'unassigned');
  assert.equal(byCrop['c.jpg'].identityId, 'legacy-profile');
  assert.equal(svc.photosForIdentity('profile-a').length, 1);
  assert.equal(svc.photosForIdentity('legacy-profile').length, 1);
  assert.equal(svc.photosForDocument('doc-1').length, 2);
  assert.equal(svc.reviewPhotos().length, 1);
});
