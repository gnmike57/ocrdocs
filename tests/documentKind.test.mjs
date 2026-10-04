/**
 * Document-kind classification. Inputs are shortened from real OCR text on the
 * live corpus, including the misfires the exclusions were added for.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(project, 'node_modules', '.cache', 'document-kind', 'dk.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'server/services/documentKind.ts')],
  bundle: true,
  outfile: out,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { classifyDocument } = await import(pathToFileURL(out).href);
const kind = (rawText, extra = {}) => classifyDocument({ filename: 'pdf_0a1b2c3d4e5f.pdf', rawText, ...extra });

test('classifies real identity documents', () => {
  assert.equal(
    kind(
      'DRIVER LICENCE VICTORIA AUSTRALIA ZHONGJIE LICENCE NO WANG 038608335 U 703/ 8 EXPLORATION LANE LICENCE EXPIRY DATE',
    ),
    'drivers_licence',
  );
  assert.equal(
    kind(
      'PB23377202AUS1907162M2511096-<428374310<<<<25 PASSPORT AUSTRALIA WANG TYLER HONGCHENG Nationality Date of expiry',
    ),
    'passport',
  );
  assert.equal(
    kind(
      'Taxation Estimate for year ended 30 June 2019 for WANG, ZHONGJIE Taxable income 74263.00 Tax on your taxable income',
    ),
    'tax_return',
  );
  assert.equal(
    kind('Westpac Account statement Statement period 1 Jul - 31 Jul Opening balance $1,000 Closing balance $900'),
    'bank_statement',
  );
});

test('does not misfile documents that merely mention an ID', () => {
  assert.equal(
    kind(
      'Credit Report ZHONGJIE WANG Report date: 30 Aug 2022 Credit Rating Excellent Driver licence 038608335 Licence number',
    ),
    'other',
  );
  assert.equal(
    kind(
      'Australian Government International COVID-19 Vaccination Certificate Passport number PA6912928 Date of issue',
    ),
    'other',
  );
  assert.equal(kind('Company Statement Extract of particulars ASIC opening balance closing balance'), 'other');
  // Medicare levy on a tax estimate is not a Medicare card.
  assert.notEqual(kind('Tax on your taxable income 15682 Medicare levy 1485'), 'medicare_card');
});

test('one weak signal is not enough; a model-supplied type wins', () => {
  assert.equal(kind('Passport'), 'other');
  assert.equal(kind('', { fieldNames: ['Driver’s Licence Details', 'Driver Licence Expiry Date'] }), 'other');
  assert.equal(kind('anything', { modelType: 'payslip' }), 'payslip');
  assert.equal(kind('anything', { modelType: 'not-a-type' }), 'other');
});
