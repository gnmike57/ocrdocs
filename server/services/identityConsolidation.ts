/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Aggressive-but-bounded consolidation of exact identity buckets.
 *
 * identityService first groups documents on an exact `family|given|dob` key.
 * On the live corpus that split one person into several profiles whenever the
 * same facts were spelled differently: `07 APR 1965` vs `07-04-1965` (the
 * numeric form was kept as raw digits because both parts are <= 12),
 * `Da-Wei Yuan` vs `Dawei Yuan`, the MRZ-style `/Zhongjie H/` given name,
 * `Josh` vs `Josh G` vs `Josh Glen`, `Qin Feng` vs `Feng Qin`, and one-letter
 * OCR slips such as `Zhongkie` / `Janeska`.
 *
 * Buckets are merged only when their DOBs reduce to the same day-first key
 * (the corpus is Australian) AND their names are compatible. Same-name,
 * different-DOB buckets are never merged: on this corpus those are other
 * people's documents that mention an applicant, not the applicant themselves.
 */

import { canonicalDob } from './dobKey';

/** Letters-only lowercase tokens; hyphens/apostrophes join, other marks split. */
export function nameTokens(value: string): string[] {
  return (value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[-'’]/g, '')
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
}

function levenshteinAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Same string, or (for names of 5+ letters) one OCR edit apart. */
function closeEnough(a: string, b: string): 'exact' | 'fuzzy' | false {
  if (a === b) return 'exact';
  if (Math.min(a.length, b.length) >= 5 && levenshteinAtMostOne(a, b)) return 'fuzzy';
  return false;
}

/** Lowercase letters-only join of a name, for exact-name bucket keys. */
function normalizeNameKey(value: string): string {
  return nameTokens(value).join('');
}

/**
 * True when two DOB keys are the same calendar month and at most one day
 * apart — the single date-digit OCR slip that was measured on this corpus
 * (`11 Nov 1986` keyed as 19861111 vs `10 Nov 1986` keyed as 19861110).
 * Unparseable or differently-shaped keys never count as adjacent.
 */
function isDayAdjacent(a: string, b: string): boolean {
  if (a === b) return false;
  if (a.length !== 8 || b.length !== 8 || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return false;
  if (a.slice(0, 6) !== b.slice(0, 6)) return false;
  return Math.abs(Number(a.slice(6)) - Number(b.slice(6))) <= 1;
}

/**
 * Day-first DOB key. Unlike canonicalDob (which keeps an ambiguous numeric
 * date as raw digits so two different people can never collide on the bare
 * key), this is only ever used together with a name match, so reading
 * `07-04-1965` as 7 April is the right call for an Australian corpus.
 */
export function looseDobKey(value: string): string {
  const raw = (value || '').trim();
  const dmy = raw.match(/^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2}|\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (dmy[3].length === 2) year = year < 30 ? 2000 + year : 1900 + year;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
      return `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
    }
  }
  return canonicalDob(raw);
}

export interface NameParts {
  givenNames: string;
  familyName: string;
}

/**
 * Undo an MRZ/slash-delimited name that OCR split in the wrong place, e.g.
 * given `/Zhongjie` + family `H/Wang` -> given `Zhongjie H` + family `Wang`.
 */
function resplitSlashName(parts: NameParts): NameParts {
  const full = `${parts.givenNames} ${parts.familyName}`;
  if (!full.includes('/')) return parts;
  const segments = full
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return parts;
  return { familyName: segments[segments.length - 1], givenNames: segments.slice(0, -1).join(' ') };
}

/** Whether two spellings plausibly name the same person (DOB checked elsewhere). */
export function namesCompatible(rawA: NameParts, rawB: NameParts): boolean {
  const a = resplitSlashName(rawA);
  const b = resplitSlashName(rawB);
  const ga = nameTokens(a.givenNames);
  const gb = nameTokens(b.givenNames);
  const fa = nameTokens(a.familyName).join('');
  const fb = nameTokens(b.familyName).join('');
  if (!fa || !fb) return false;

  // `Qin Feng` vs `Feng Qin`: identical letters, order swapped.
  const all = (g: string[], f: string) => [...g, f].sort().join(' ');
  if (all(ga, fa) === all(gb, fb)) return true;

  const family = closeEnough(fa, fb);
  if (!family) return false;

  // A bucket with no given name at all (`Wang`, same DOB) folds into the named one.
  if (ga.length === 0 || gb.length === 0) return family === 'exact';

  const joinedA = ga.join('');
  const joinedB = gb.join('');
  // `Hong Yu` vs `Hongyu`, `Da-Wei` vs `Dawei` (already joined by nameTokens).
  if (joinedA === joinedB) return true;
  // One OCR slip is tolerated on ONE side only, never on both names at once.
  if (family === 'fuzzy') return false;
  // `Josh` / `Josh G` / `Josh Glen`, `Zhongjie H` / `Zhongjie George`.
  if (ga[0] === gb[0]) return true;
  return closeEnough(joinedA, joinedB) === 'fuzzy';
}

export interface Bucket extends NameParts {
  id: string;
  dob: string;
  size: number;
  /**
   * Format-valid government identifiers (licence + passport keys) observed on
   * this bucket's documents. Present only when the caller has them; identical
   * government-issued numbers are person-unique, so a shared identifier between
   * two same-DOB buckets whose names disagree only on the SURNAME (maiden vs
   * married name) is strong enough evidence to merge — but only when the names
   * still share a token, so a reference document that merely mentions another
   * person's number can never weld two different people together.
   */
  identifiers?: ReadonlySet<string>;
}

/**
 * Union compatible buckets that share a DOB key. Returns member id -> cluster
 * id, where the cluster id is the id of its largest member (ties broken by id),
 * so an existing link to the dominant profile keeps working after a merge.
 */
export function consolidateBuckets(buckets: Bucket[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const byId = new Map(buckets.map((b) => [b.id, b]));
  const better = (x: string, y: string) => {
    const bx = byId.get(x)!;
    const by = byId.get(y)!;
    return bx.size !== by.size ? (bx.size > by.size ? x : y) : x < y ? x : y;
  };
  for (const b of buckets) parent.set(b.id, b.id);

  const byDob = new Map<string, Bucket[]>();
  for (const b of buckets) {
    const key = looseDobKey(b.dob);
    const list = byDob.get(key);
    if (list) list.push(b);
    else byDob.set(key, [b]);
  }
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const keep = better(ra, rb);
    parent.set(keep === ra ? rb : ra, keep);
  };
  const nameless = (b: Bucket) => nameTokens(b.givenNames).length === 0;
  const sharesNameToken = (a: Bucket, b: Bucket): boolean => {
    const ta = new Set([...nameTokens(a.givenNames), ...nameTokens(a.familyName)]);
    for (const t of [...nameTokens(b.givenNames), ...nameTokens(b.familyName)]) {
      if (ta.has(t)) return true;
    }
    return false;
  };
  for (const list of byDob.values()) {
    const named = list.filter((b) => !nameless(b));
    for (let i = 0; i < named.length; i += 1) {
      for (let j = i + 1; j < named.length; j += 1) {
        if (namesCompatible(named[i], named[j])) union(named[i].id, named[j].id);
      }
    }
    // Same-DOB buckets sharing a format-valid government identifier merge when
    // their names still share a token: one person recorded under two surnames
    // (maiden/married) with the same passport and licence. A reference document
    // that merely mentions somebody else's number has no shared name token, so
    // it cannot weld two different people together.
    for (let i = 0; i < named.length; i += 1) {
      for (let j = i + 1; j < named.length; j += 1) {
        const a = named[i];
        const b = named[j];
        if (!a.identifiers || !b.identifiers) continue;
        let shared = false;
        for (const id of a.identifiers)
          if (b.identifiers.has(id)) {
            shared = true;
            break;
          }
        if (shared && sharesNameToken(a, b)) union(a.id, b.id);
      }
    }
    // A bucket with only a family name matches every same-surname person with
    // that DOB, so it must never bridge them: it folds in only when all of its
    // named matches are already one person.
    for (const bare of list.filter(nameless)) {
      const roots = new Set(named.filter((b) => namesCompatible(bare, b)).map((b) => find(b.id)));
      if (roots.size === 1) union(bare.id, [...roots][0]);
    }
  }

  // Day-adjacent DOBs under an EXACT name match are one person with an OCR slip
  // in a single date digit (measured: `11 Nov 1986` vs `10 Nov 1986` on the same
  // name). This pass is deliberately narrower than namesCompatible — both the
  // given and family names must match exactly — and only ever moves the day by
  // one, so two genuinely different people (siblings, repeated common names)
  // with different months or years stay separate.
  const byName = new Map<string, Bucket[]>();
  for (const b of buckets) {
    if (nameless(b)) continue;
    const key = `${normalizeNameKey(b.familyName)}|${normalizeNameKey(b.givenNames)}`;
    const list = byName.get(key);
    if (list) list.push(b);
    else byName.set(key, [b]);
  }
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (isDayAdjacent(looseDobKey(list[i].dob), looseDobKey(list[j].dob))) union(list[i].id, list[j].id);
      }
    }
  }
  const result = new Map<string, string>();
  for (const b of buckets) result.set(b.id, find(b.id));
  return result;
}

/** Licence numbers compared as upper-case alphanumerics, ignoring a state suffix. */
export function licenceKey(value: string): string {
  const cleaned = (value || '')
    .toUpperCase()
    .replace(/\b(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\b/g, '')
    .replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 6 && /\d/.test(cleaned) ? cleaned : '';
}

/**
 * Licence keys of a field value. Cells frequently carry TWO numbers glued by a
 * separator (`38608335; D0736379` — the card number and another card), so every
 * part is a candidate; each part is reduced by `licenceKey`.
 */
export function licenceKeysOf(value: string): string[] {
  const out: string[] = [];
  for (const part of (value || '').split(/[;,/]/)) {
    const key = licenceKey(part);
    if (key) out.push(key);
  }
  return [...new Set(out)];
}

/** Street address compared on its first number plus letters, e.g. `14ceilcircuit`. */
export function addressKey(value: string): string {
  const lower = (value || '').toLowerCase();
  // Prefer the street number directly adjacent to the street name: `U1/138
  // Moriah Street` must key on `138moriah`, not on the unit `1`. Trailing
  // road-type abbreviations (RD, AV) are too short to join the key, which is
  // fine as long as BOTH sides of the comparison use the same rule.
  const street = lower.match(/(\d+)\s*([a-z]{3,})(?:\s+([a-z]{3,}))?/);
  if (street) return `${street[1]}${street[2]}${street[3] ?? ''}`;
  const number = lower.match(/\d+/)?.[0] ?? '';
  const words = lower
    .replace(/[^a-z ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 2)
    .join('');
  return number && words.length >= 4 ? `${number}${words}` : '';
}
