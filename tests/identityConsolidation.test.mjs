/**
 * Identity consolidation, pinned to spelling splits measured on the live
 * corpus (160 exact buckets -> 126 people) and to the merges it must refuse.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(project, "node_modules", ".cache", "identity-consolidation", "ic.mjs");
await esbuild.build({
  entryPoints: [path.join(project, "server/services/identityConsolidation.ts")],
  bundle: true, outfile: out, format: "esm", platform: "node", packages: "external", logLevel: "warning",
});
const { consolidateBuckets, looseDobKey, namesCompatible, licenceKey } = await import(pathToFileURL(out).href);

let n = 0;
const b = (givenNames, familyName, dob, size = 1) => ({ id: `id${n++}`, givenNames, familyName, dob, size });
const clusters = (buckets) => {
  const m = consolidateBuckets(buckets);
  const groups = new Map();
  for (const x of buckets) groups.set(m.get(x.id), [...(groups.get(m.get(x.id)) ?? []), `${x.givenNames} ${x.familyName}`.trim()]);
  return [...groups.values()].map((g) => g.sort().join(" + ")).sort();
};

test("day-first DOB key unifies numeric and month-name spellings", () => {
  assert.equal(looseDobKey("07-04-1965"), looseDobKey("07 APR 1965"));
  assert.equal(looseDobKey("8/02/1992"), looseDobKey("08 FEB 1992"));
  assert.equal(looseDobKey("04 / 03 / 1968"), looseDobKey("1968.03.04"));
  assert.notEqual(looseDobKey("09/02/1991"), looseDobKey("02/09/1991"));
});

test("merges real spelling variants of one person", () => {
  assert.deepEqual(clusters([b("Thomas", "Chai", "07 APR 1965"), b("Thomas", "Chai", "07-04-1965"), b("Thomas Bui Kiun", "Chai", "07 April 1965")]).length, 1);
  assert.equal(clusters([b("Da-Wei", "Yuan", "1968.03.04"), b("Dawei", "Yuan", "04-03-1968")]).length, 1);
  assert.equal(clusters([b("Qin", "Feng", "29-10-1971"), b("Feng", "Qin", "29 OCT 1971")]).length, 1);
  assert.equal(clusters([b("Natasha", "Janeska", "25 DEC 1989"), b("Natasha", "Janeski", "25-12-1989")]).length, 1);
  assert.equal(clusters([b("/Zhongjie", "H/Wang", "23 DEC 1989"), b("Zhongkie", "Wang", "23 Dec 1989"), b("Zhongjie", "Wang", "23-12-1989", 47)]).length, 1);
  assert.equal(clusters([b("Hong Yu", "He", "16 Oct 1982"), b("Hongyu", "He", "16-10-1982", 4)]).length, 1);
});

test("never merges different people", () => {
  // Same name, different DOB: other people's documents mentioning an applicant.
  assert.equal(clusters([b("Zhongjie", "Wang", "23-12-1989"), b("Zhongjie", "Wang", "14/06/1988")]).length, 2);
  // Same DOB + surname, different given names.
  assert.equal(clusters([b("Zhongjie", "Wang", "23-12-1989"), b("Xiaoguang", "Wang", "23/12/1989")]).length, 2);
  // Different surnames (maiden/married or different person) are left for a human.
  assert.equal(clusters([b("Weijuan", "Zhu", "10 DEC 1985"), b("Weijuan", "Wang", "10 DEC 1985")]).length, 2);
  // Only one OCR slip across both names.
  assert.equal(namesCompatible({ givenNames: "Natasha", familyName: "Janeska" }, { givenNames: "Natasja", familyName: "Janeski" }), false);
});

test("a surname-only bucket cannot bridge two different people", () => {
  const got = clusters([b("", "Wang", "23-12-1989", 3), b("Zhongjie", "Wang", "23-12-1989", 47), b("Xiaoguang", "Wang", "23/12/1989")]);
  assert.equal(got.length, 3, got.join(" | "));
  // ...but folds in when its only named match is one person.
  assert.equal(clusters([b("", "Lau", "08-12-1985"), b("Yiu San", "Lau", "08-12-1985")]).length, 1);
});

test("the merged profile keeps the id of its largest bucket", () => {
  const big = b("Zhongjie", "Wang", "23-12-1989", 47);
  const small = b("Zhongjie George", "Wang", "23/12/1989", 1);
  const m = consolidateBuckets([small, big]);
  assert.equal(m.get(small.id), big.id);
});

test("licence numbers compare as alphanumerics without state suffix", () => {
  assert.equal(licenceKey("83920194 VIC"), licenceKey("83920194"));
  assert.equal(licenceKey("P5151420"), "P5151420");
  assert.equal(licenceKey("gov au"), "");
});
