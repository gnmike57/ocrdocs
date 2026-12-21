/**
 * CriticalFieldsReviewPanel SSR + wiring contract gate.
 *
 * Bundles the real component with esbuild, seeds the initial items/loading
 * state via an onLoad plugin (same pattern as layoutGate.test.mjs), and
 * renders synthetic rows with react-dom/server. Also asserts App.tsx wires the
 * status-bar button to the lazy panel. Synthetic fixtures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'critical-review-ui-test');
const componentPath = path.join(project, 'src', 'components', 'CriticalFieldsReviewPanel.tsx');

const ITEMS_STATE = 'const [items, setItems] = useState<CriticalFieldItem[]>([]);';
const ITEMS_SEEDED =
  'const [items, setItems] = useState<CriticalFieldItem[]>((globalThis as any).__CRITICAL_REVIEW_ITEMS__ ?? []);';
const LOADING_STATE = 'const [loading, setLoading] = useState(true);';
const LOADING_SEEDED =
  'const [loading, setLoading] = useState<boolean>((globalThis as any).__CRITICAL_REVIEW_LOADING__ ?? true);';

const seedPlugin = {
  name: 'critical-review-ui-ssr-seed',
  setup(build) {
    build.onLoad({ filter: /CriticalFieldsReviewPanel\.tsx$/ }, async (args) => {
      const raw = await fs.promises.readFile(args.path, 'utf8');
      for (const needed of [ITEMS_STATE, LOADING_STATE]) {
        if (!raw.includes(needed)) {
          throw new Error(`criticalFieldsReviewUi: state declaration changed (missing: ${needed})`);
        }
      }
      const seeded = raw.replace(ITEMS_STATE, ITEMS_SEEDED).replace(LOADING_STATE, LOADING_SEEDED);
      return { contents: seeded, loader: 'tsx' };
    });
  },
};

async function buildRenderer() {
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fs.mkdirSync(tempDir, { recursive: true });
  const entryPath = path.join(tempDir, 'entry.mjs');
  const outfile = path.join(tempDir, 'renderer.mjs');
  let importPath = path.relative(tempDir, componentPath).split(path.sep).join('/');
  if (!importPath.startsWith('.')) importPath = `./${importPath}`;
  fs.writeFileSync(
    entryPath,
    [
      "import React from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { CriticalFieldsReviewPanel } from '${importPath}';`,
      'export function render(items) {',
      '  globalThis.__CRITICAL_REVIEW_ITEMS__ = items;',
      '  globalThis.__CRITICAL_REVIEW_LOADING__ = false;',
      '  try {',
      '    return renderToStaticMarkup(React.createElement(CriticalFieldsReviewPanel, { onClose: () => {} }));',
      '  } finally {',
      '    delete globalThis.__CRITICAL_REVIEW_ITEMS__;',
      '    delete globalThis.__CRITICAL_REVIEW_LOADING__;',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  await esbuild.build({
    entryPoints: [entryPath],
    outfile,
    bundle: true,
    write: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
    plugins: [seedPlugin],
  });
  return import(pathToFileURL(outfile).href);
}

test('critical-fields review panel renders synthetic invalid rows and App wiring', async () => {
  const renderer = await buildRenderer();
  const items = [
    {
      fieldId: 'field-synthetic-1',
      fieldName: 'Bank State Branch (BSB)',
      reason: 'bsb_shape',
      documentId: 'doc-synthetic-1',
      fieldValue: 'NOT-A-BSB',
      correctedValue: null,
      approved: 0,
    },
    {
      fieldId: 'field-synthetic-2',
      fieldName: 'Date of Birth (DOB)',
      reason: 'dob_shape',
      documentId: 'doc-synthetic-2',
      fieldValue: 'unknown',
      correctedValue: '01/01/1990',
      approved: 0,
    },
  ];
  const html = renderer.render(items);
  assert.match(html, /Critical fields review/);
  assert.match(html, /2 remaining \/ 2 invalid/);
  assert.match(html, /Bank State Branch \(BSB\)/);
  assert.match(html, /bsb_shape/);
  assert.match(html, /href="\/api\/documents\/doc-synthetic-1\/file"/);
  assert.match(html, /Open document/);
  assert.match(html, /NOT-A-BSB/);
  assert.match(html, /aria-label="Close critical fields review"/);
  assert.match(html, />Edit</);
  assert.match(html, />Clear</);
  assert.doesNotMatch(html, /Loading critical-field review/);

  const app = await fs.promises.readFile(path.join(project, 'src', 'App.tsx'), 'utf8');
  assert.match(app, /CriticalFieldsReviewPanel/);
  assert.match(app, /criticalReviewOpen/);
  assert.match(app, /setCriticalReviewOpen\(true\)/);
  assert.match(app, /lazy\(\(\) =>/);
});
