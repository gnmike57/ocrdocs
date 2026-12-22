import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('browser suite has an explicit fail-fast command', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const script = packageJson.scripts['test:browser'];
  assert.match(script, /^node --test/);
  assert.match(script, /tests\/browser\/.*\.test\.mjs/);
  assert.doesNotMatch(script, /\|\||2>nul|>nul/i);
  // Explicit file list (no glob): the contract, the review flow, and the
  // critical-fields panel E2E must all run.
  assert.doesNotMatch(script, /\*/);
  const listed = script.split(/\s+/).filter((token) => token.endsWith('.test.mjs'));
  assert.deepEqual(listed, [
    'tests/browser/suiteContract.test.mjs',
    'tests/browser/reviewFlow.test.mjs',
    'tests/browser/criticalFieldsReview.test.mjs',
  ]);
  // Playwright is pinned exactly; the harness must not rely on a floating range.
  assert.equal(packageJson.devDependencies.playwright, '1.62.1');
  const harness = await fs.readFile(path.join(root, 'tests/browser/browserHarness.mjs'), 'utf8');
  assert.match(harness, /OCRDOCS_PLAYWRIGHT_MODULE/);
  assert.match(harness, /createRequire/);
  assert.match(harness, /OCRDOCS_CHROMIUM_PATH/);
  assert.match(harness, /channel: 'chrome'/);
  assert.match(harness, /OCRDOCS_TEST_TMPDIR/);
  assert.match(harness, /CI === 'true'/);
  // CI must run both blocking browser + deployment suites and split Python.
  const ci = await fs.readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /npm run test:deployment/);
  assert.match(ci, /npm run test:browser/);
  assert.match(ci, /playwright install/);
  assert.match(ci, /continue-on-error: true/);
});
