/**
 * Bulk-add smoke test: mirrors the browser "Upload Folder" button exactly.
 *
 * The UI (src/components/IdentitiesView.tsx -> uploadFolderBatch) sends every
 * selected file as multipart field 'files' plus a JSON 'paths' array, in ONE
 * request, straight to POST /api/documents/batch. That route is intentionally
 * un-authenticated (same as POST /api/documents), so no token is involved.
 *
 * Usage: node bulk-smoke.mjs <baseUrl> <fixtureDir>
 */
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const baseUrl = process.argv[2] || 'http://127.0.0.1:3000';
const fixture = process.argv[3];
if (!fixture) {
  console.error('usage: node bulk-smoke.mjs <baseUrl> <fixtureDir>');
  process.exit(2);
}

const walk = (dir, acc = []) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, acc);
    else if (e.isFile()) acc.push(full);
  }
  return acc;
};

const paths = walk(fixture);
const form = new FormData();
for (const p of paths) {
  const bytes = readFileSync(p);
  // Mirrors the browser: field name 'files', filename = bare basename.
  form.append('files', new Blob([bytes]), p.slice(fixture.length + 1).split(/[\\/]/).pop());
}
form.append('paths', JSON.stringify(paths.map((p) => relative(fixture, p).replaceAll('\\', '/'))));

console.log(`[bulk] ${baseUrl}/api/documents/batch with ${paths.length} file(s) from ${fixture}`);
const t0 = Date.now();
const res = await fetch(`${baseUrl}/api/documents/batch`, { method: 'POST', body: form });
const ms = Date.now() - t0;
const body = await res.json().catch(() => ({}));
console.log(`[bulk] HTTP ${res.status} in ${ms}ms ->`, JSON.stringify(body, null, 2));

if (!res.ok) process.exit(1);

// Prove the documents actually landed as rows + jobs, not just a 202.
const docs = await (await fetch(`${baseUrl}/api/documents`)).json();
const names = new Set(docs.map((d) => d.filename));
const wanted = paths.map((p) => p.split(/[\\/]/).pop());
console.log(`[bulk] total documents in DB: ${docs.length}`);
for (const w of wanted) {
  console.log(`  ${names.has(w) ? 'PRESENT ' : 'missing '} ${w}`);
}
const health = await (await fetch(`${baseUrl}/api/health`)).json();
console.log('[bulk] health:', JSON.stringify(health).slice(0, 300));
const missing = wanted.filter((w) => !names.has(w));
process.exit(missing.length === 0 ? 0 : 3);
