/**
 * Identity consolidation, pinned to spelling splits measured on the live
 * corpus (160 exact buckets -> 126 people) and to the merges it must refuse.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(project, 'node_modules', '.cache', 'identity-consolidation', 'ic.mjs');
await esbuild.build({
  entryPoints: [path.join(project, 'server/services/identityConsolidation.ts')],
  bundle: true,
  outfile: out,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  logLevel: 'warning',
});
const { consolidateBuckets, looseDobKey, namesCompatible, licenceKey } = await import(pathToFileURL(out).href);

let n = 0;
const b = (givenNames, familyName, dob, size = 1, identifiers = []) => ({
  id: `id${n++}`,
  givenNames,
  familyName,
  dob,
  size,
  ...(identifiers.length ? { identifiers: new Set(identifiers) } : {}),
});
const clusters = (buckets) => {
  const m = consolidateBuckets(buckets);
  const groups = new Map();
  for (const x of buckets)
    groups.set(m.get(x.id), [...(groups.get(m.get(x.id)) ?? []), `${x.givenNames} ${x.familyName}`.trim()]);
  return [...groups.values()].map((g) => g.sort().join(' + ')).sort();
};

test('day-first DOB key unifies numeric and month-name spellings', () => {
  assert.equal(looseDobKey('07-04-1965'), looseDobKey('07 APR 1965'));
  assert.equal(looseDobKey('8/02/1992'), looseDobKey('08 FEB 1992'));
  assert.equal(looseDobKey('04 / 03 / 1968'), looseDobKey('1968.03.04'));
  assert.notEqual(looseDobKey('09/02/1991'), looseDobKey('02/09/1991'));
});

test('merges real spelling variants of one person', () => {
  assert.deepEqual(
    clusters([
      b('Thomas', 'Chai', '07 APR 1965'),
      b('Thomas', 'Chai', '07-04-1965'),
      b('Thomas Bui Kiun', 'Chai', '07 April 1965'),
    ]).length,
    1,
  );
  assert.equal(clusters([b('Da-Wei', 'Yuan', '1968.03.04'), b('Dawei', 'Yuan', '04-03-1968')]).length, 1);
  assert.equal(clusters([b('Qin', 'Feng', '29-10-1971'), b('Feng', 'Qin', '29 OCT 1971')]).length, 1);
  assert.equal(clusters([b('Natasha', 'Janeska', '25 DEC 1989'), b('Natasha', 'Janeski', '25-12-1989')]).length, 1);
  assert.equal(
    clusters([
      b('/Zhongjie', 'H/Wang', '23 DEC 1989'),
      b('Zhongkie', 'Wang', '23 Dec 1989'),
      b('Zhongjie', 'Wang', '23-12-1989', 47),
    ]).length,
    1,
  );
  assert.equal(clusters([b('Hong Yu', 'He', '16 Oct 1982'), b('Hongyu', 'He', '16-10-1982', 4)]).length, 1);
});

test('never merges different people', () => {
  // Same name, different DOB: other people's documents mentioning an applicant.
  assert.equal(clusters([b('Zhongjie', 'Wang', '23-12-1989'), b('Zhongjie', 'Wang', '14/06/1988')]).length, 2);
  // Same DOB + surname, different given names.
  assert.equal(clusters([b('Zhongjie', 'Wang', '23-12-1989'), b('Xiaoguang', 'Wang', '23/12/1989')]).length, 2);
  // Different surnames (maiden/married or different person) are left for a human.
  assert.equal(clusters([b('Weijuan', 'Zhu', '10 DEC 1985'), b('Weijuan', 'Wang', '10 DEC 1985')]).length, 2);
  // Only one OCR slip across both names.
  assert.equal(
    namesCompatible({ givenNames: 'Natasha', familyName: 'Janeska' }, { givenNames: 'Natasja', familyName: 'Janeski' }),
    false,
  );
});

test('a surname-only bucket cannot bridge two different people', () => {
  const got = clusters([
    b('', 'Wang', '23-12-1989', 3),
    b('Zhongjie', 'Wang', '23-12-1989', 47),
    b('Xiaoguang', 'Wang', '23/12/1989'),
  ]);
  assert.equal(got.length, 3, got.join(' | '));
  // ...but folds in when its only named match is one person.
  assert.equal(clusters([b('', 'Lau', '08-12-1985'), b('Yiu San', 'Lau', '08-12-1985')]).length, 1);
});

test('the merged profile keeps the id of its largest bucket', () => {
  const big = b('Zhongjie', 'Wang', '23-12-1989', 47);
  const small = b('Zhongjie George', 'Wang', '23/12/1989', 1);
  const m = consolidateBuckets([small, big]);
  assert.equal(m.get(small.id), big.id);
});

test('licence numbers compare as alphanumerics without state suffix', () => {
  assert.equal(licenceKey('83920194 VIC'), licenceKey('83920194'));
  assert.equal(licenceKey('P5151420'), 'P5151420');
  assert.equal(licenceKey('gov au'), '');
});

test('identical government identifiers merge a maiden/married surname pair', () => {
  // Measured on the live corpus: one person, same DOB, same passport AND the
  // same licence, recorded under both her maiden and married surnames.
  const got = clusters([
    b('Weijuan', 'Zhu', '10 DEC 1985', 5, ['PB2486846', '097564991']),
    b('Weijuan', 'Wang', '10-12-1985', 1, ['PB2486846', '097564991']),
    b('Michelle', 'Yuan', '17 APR 1964', 1, ['RA4916865']),
    b('Michelle', 'Wang', '17-04-1964', 1, ['RA4916865']),
  ]);
  assert.equal(got.length, 2, got.join(' | '));
  assert.ok(got.some((g) => g.includes('Weijuan Zhu') && g.includes('Weijuan Wang')));
  assert.ok(got.some((g) => g.includes('Michelle Yuan') && g.includes('Michelle Wang')));
});

test('a shared identifier without a shared name token must NOT merge', () => {
  // A reference/sample document can mention another person's passport; the
  // names share nothing, so the buckets stay separate (Ellen Maxwell's doc
  // carrying Tyler Wang's passport on the live corpus).
  assert.equal(
    clusters([
      b('Tyler Hongcheng', 'Wang', '23-12-1989', 6, ['PB2337720']),
      b('Ellen', 'Maxwell', '23-12-1989', 1, ['PB2337720']),
    ]).length,
    2,
  );
});

test('identifiers only help when they actually match', () => {
  assert.equal(
    clusters([
      b('Weijuan', 'Zhu', '10 DEC 1985', 5, ['PB2486846']),
      b('Weijuan', 'Wang', '10-12-1985', 1, ['EH9692611']),
    ]).length,
    2,
  );
});

test('an exact name with a one-day DOB slip merges (single date-digit OCR error)', () => {
  // Measured: `QINGYUN CHEN` keyed 19861111 vs 19861110 — one digit of one
  // field, everything else identical.
  assert.equal(clusters([b('Qingyun', 'Chen', '11 Nov 1986', 3), b('Qingyun', 'Chen', '10-11-1986', 1)]).length, 1);
  // Different months or years are NOT day-adjacent and stay separate.
  assert.equal(clusters([b('Qingyun', 'Chen', '11 Nov 1986', 3), b('Qingyun', 'Chen', '11 Dec 1986', 1)]).length, 2);
  assert.equal(clusters([b('Qingyun', 'Chen', '11 Nov 1986', 3), b('Qingyun', 'Chen', '10-11-1987', 1)]).length, 2);
  // Different given names with the same surname are not an exact name match.
  assert.equal(clusters([b('Zhongjie', 'Wang', '11 Nov 1986', 3), b('Xiaoguang', 'Wang', '10-11-1986', 1)]).length, 2);
});
