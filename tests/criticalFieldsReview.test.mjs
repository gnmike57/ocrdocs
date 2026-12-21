/**
 * Critical-field review queue API tests (synthetic fixtures only).
 *
 * Builds the real Express app with an isolated SQLite DB, creates a synthetic
 * native-text document, marks one critical field invalid in the audit table,
 * and verifies the review endpoint plus existing correction/clear/approve
 * routes. No real corpus data or PHI is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const project = path.resolve(__dirname, '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'critical-fields-review-test');
fs.rmSync(tempDir, { recursive: true, force: true });
fs.mkdirSync(tempDir, { recursive: true });

async function loadServer() {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = path.join(tempDir, 'app.db');
  process.env.STORAGE_ROOT = path.join(tempDir, 'storage');
  const outfile = path.join(tempDir, 'server.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server.ts')],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
  });
  return import(pathToFileURL(outfile).href);
}

async function uploadText(baseUrl, text, filename = 'synthetic-review.txt') {
  const boundary = '----criticalReviewBoundary';
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    text +
    `\r\n--${boundary}--\r\n`;
  const res = await fetch(`${baseUrl}/api/documents`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  return { status: res.status, json: await res.json() };
}

test('critical-field review API lists invalid audit rows and exposes correction, clear, and approve flow', async (t) => {
  const serverModule = await loadServer();
  const server = http.createServer(serverModule.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let db;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    serverModule.closeDb?.();
    db?.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows if a handle is still closing.
    }
  });

  const upload = await uploadText(
    baseUrl,
    'Family Name: SYNTHETIC\nGiven Names: TESTER\nDate of Birth: 01/01/1990\nBSB: 062-000\nAccount Number: 123456789\n',
  );
  assert.equal(upload.status, 201);
  const extractionId = upload.json.extraction.id;
  const fieldsRes = await fetch(`${baseUrl}/api/extractions/${extractionId}/fields`);
  assert.equal(fieldsRes.status, 200);
  const fields = (await fieldsRes.json()).fields;
  const bsb = fields.find((f) => f.field_name === 'Bank State Branch (BSB)');
  assert.ok(bsb?.id, 'synthetic upload must produce a BSB field row');

  db = new Database(process.env.DATABASE_PATH);
  db.exec(`
    CREATE TABLE IF NOT EXISTS critical_field_audit (
      field_id TEXT PRIMARY KEY,
      field_name TEXT NOT NULL,
      verdict TEXT NOT NULL,
      reason TEXT NOT NULL,
      checked_at TEXT NOT NULL
    );
  `);
  db.prepare(
    'INSERT OR REPLACE INTO critical_field_audit(field_id, field_name, verdict, reason, checked_at) VALUES (?,?,?,?,?)',
  ).run(bsb.id, 'Bank State Branch (BSB)', 'invalid', 'bsb_shape', '2026-12-22T00:00:00Z');

  // A valid row must not leak into the review queue.
  const other = fields.find((f) => f.field_name === 'Given Names / First Name' && f.id);
  assert.ok(other?.id);
  db.prepare(
    'INSERT OR REPLACE INTO critical_field_audit(field_id, field_name, verdict, reason, checked_at) VALUES (?,?,?,?,?)',
  ).run(other.id, 'Given Names / First Name', 'valid', 'not_critical', '2026-12-22T00:00:00Z');

  const listRes = await fetch(`${baseUrl}/api/critical-fields/review`);
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.count, 1);
  assert.equal(list.items.length, 1);
  assert.deepEqual(Object.keys(list.items[0]).sort(), [
    'approved',
    'correctedValue',
    'documentId',
    'fieldId',
    'fieldName',
    'fieldValue',
    'reason',
  ]);
  assert.equal(list.items[0].fieldId, bsb.id);
  assert.equal(list.items[0].fieldName, 'Bank State Branch (BSB)');
  assert.equal(list.items[0].reason, 'bsb_shape');
  assert.equal(list.items[0].documentId, upload.json.document.id);
  assert.equal(list.items[0].fieldValue, '062-000');
  assert.equal(list.items[0].correctedValue, null);
  assert.equal(list.items[0].approved, 0);

  // Save a valid replacement; original extracted value must remain intact.
  const patch = await fetch(`${baseUrl}/api/fields/${bsb.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ correctedValue: '083-004' }),
  });
  assert.equal(patch.status, 200);
  const patched = (await patch.json()).field;
  assert.equal(patched.corrected_value, '083-004');
  assert.equal(patched.field_value, '062-000');

  // Approve route still works on a supplied correction.
  const approve = await fetch(`${baseUrl}/api/fields/${bsb.id}/approve`, { method: 'POST' });
  assert.equal(approve.status, 200);
  assert.equal((await approve.json()).field.approved, 1);

  // Clear a garbage value using correctedValue: '' (audit treats empty as empty, not invalid).
  const clear = await fetch(`${baseUrl}/api/fields/${bsb.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ correctedValue: '' }),
  });
  assert.equal(clear.status, 200);
  const cleared = (await clear.json()).field;
  assert.equal(cleared.corrected_value, '');
  assert.equal(cleared.field_value, '062-000');

  // The review row disappears once the audit verdict is refreshed.
  db.prepare("UPDATE critical_field_audit SET verdict='empty', reason='empty' WHERE field_id=?").run(bsb.id);
  const after = await (await fetch(`${baseUrl}/api/critical-fields/review`)).json();
  assert.equal(after.count, 0);
  assert.deepEqual(after.items, []);
});
