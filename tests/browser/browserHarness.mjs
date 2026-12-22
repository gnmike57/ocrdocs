/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shared Playwright + real-app harness for browser tests.
 *
 * - `OCRDOCS_PLAYWRIGHT_MODULE` (via createRequire) takes precedence over
 *   `import('playwright')` so hosts where Playwright lives outside the
 *   release's read-only node_modules (e.g. GX10 as `nick`) can run the tests.
 * - Launch order: bundled browser -> `OCRDOCS_CHROMIUM_PATH` executablePath
 *   -> `channel: 'chrome'`.
 * - Temp dirs live under `OCRDOCS_TEST_TMPDIR || os.tmpdir()` with a
 *   `node_modules` junction/symlink back to the project so the esbuild
 *   bundle's external imports resolve.
 * - `CI=true` makes a missing browser/module a hard failure; otherwise tests
 *   skip cleanly.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const projectRoot = path.resolve(__dirname, '../..');

export class SkipReasonError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkipReasonError';
  }
}

/** Hard-fail under CI=true; otherwise skip the test with a clear reason. */
export function skipOrFail(t, reason) {
  if (process.env.CI === 'true') {
    throw new Error(reason);
  }
  t.skip(reason);
  return true;
}

/** Resolve Playwright's chromium launcher or null when unavailable. */
export async function loadChromium() {
  const override = process.env.OCRDOCS_PLAYWRIGHT_MODULE;
  if (override) {
    try {
      const require = createRequire(import.meta.url);
      const mod = require(override);
      if (mod?.chromium) return mod.chromium;
      throw new Error('module does not export chromium');
    } catch (err) {
      if (process.env.CI === 'true') {
        throw new Error(`OCRDOCS_PLAYWRIGHT_MODULE could not be loaded (${override}): ${err.message}`);
      }
      return null;
    }
  }
  try {
    const mod = await import('playwright');
    const chromium = mod.chromium ?? mod.default?.chromium;
    if (chromium) return chromium;
  } catch {
    // Playwright not installed.
  }
  return null;
}

/**
 * Launch Chromium using bundled browser, then OCRDOCS_CHROMIUM_PATH, then
 * installed Chrome. Returns null when nothing works outside CI.
 */
export async function launchChromium(chromium, options = {}) {
  const base = { headless: true, ...options };
  const attempts = [() => chromium.launch(base)];
  if (process.env.OCRDOCS_CHROMIUM_PATH) {
    attempts.push(() => chromium.launch({ ...base, executablePath: process.env.OCRDOCS_CHROMIUM_PATH }));
  }
  attempts.push(() => chromium.launch({ ...base, channel: 'chrome' }));
  let lastError = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (err) {
      lastError = err;
    }
  }
  if (process.env.CI === 'true') {
    throw new Error(`no usable Chromium for Playwright: ${lastError?.message || lastError}`);
  }
  return null;
}

/** Create a unique temp directory under OCRDOCS_TEST_TMPDIR || os.tmpdir(). */
export function makeTempDir(prefix = 'ocrdocs-browser') {
  const base = process.env.OCRDOCS_TEST_TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

/** Best-effort recursive cleanup (Windows may briefly hold file handles). */
export function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Best-effort cleanup.
  }
}

/** Minimal native-text PDF builder used by the upload flows. */
export function buildTextPdf(lines) {
  const contentStream = lines.map((line, i) => `1 0 0 1 50 ${750 - i * 20} Tm (${line}) Tj`).join('\n');
  const content = `BT /F1 12 Tf\n${contentStream}\nET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

/**
 * Bundle server.ts, mount the built SPA from dist/, and listen on an
 * ephemeral 127.0.0.1 port. Throws SkipReasonError when dist/ is missing.
 */
export async function startAppServer({ project = projectRoot, tempDir }) {
  const dir = tempDir || makeTempDir('ocrdocs-app');
  if (!fs.existsSync(path.join(project, 'dist', 'index.html'))) {
    throw new SkipReasonError('dist/ is not built; run `npm run build` before browser coverage');
  }

  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = path.join(dir, 'app.db');
  process.env.STORAGE_ROOT = path.join(dir, 'storage');

  // External imports in the bundle resolve against the nearest node_modules.
  const nodeModulesLink = path.join(dir, 'node_modules');
  if (!fs.existsSync(nodeModulesLink)) {
    fs.symlinkSync(path.join(project, 'node_modules'), nodeModulesLink, process.platform === 'win32' ? 'junction' : 'dir');
  }

  const outfile = path.join(dir, 'server.mjs');
  await esbuild.build({
    entryPoints: [path.join(project, 'server.ts')],
    bundle: true,
    write: true,
    outfile,
    format: 'esm',
    platform: 'node',
    packages: 'external',
  });
  const serverModule = await import(pathToFileURL(outfile).href);

  // `app` only carries API routes; the SPA is mounted inside startServer().
  // Mount the built assets the same way production does so the browser has a
  // page to load.
  const express = (await import('express')).default;
  serverModule.app.use(express.static(path.join(project, 'dist')));
  // Express 5 (path-to-regexp v8) rejects a bare '*' wildcard route at
  // registration time -- '/*splat' is the named-wildcard equivalent. Same
  // bug independently exists (and is fixed) in server.ts's own production
  // catch-all; this harness bypasses startServer() so it needs its own fix.
  serverModule.app.get('/*splat', (_req, res) => {
    res.sendFile(path.join(project, 'dist', 'index.html'));
  });

  const server = http.createServer(serverModule.app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => server.close(resolve));
    try {
      serverModule.closeDb?.();
    } catch {
      // Ignore close errors during teardown.
    }
  }

  return {
    baseUrl,
    server,
    app: serverModule.app,
    serverModule,
    tempDir: dir,
    dbPath: process.env.DATABASE_PATH,
    storageRoot: process.env.STORAGE_ROOT,
    close,
  };
}
