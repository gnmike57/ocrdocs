/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Sanitisers for free-text Medicare index fields whose upstream extraction
 * occasionally captured form labels or OCR fragments instead of values:
 *   - `address_full` can be a label fragment such as "Medicare: 2020623901";
 *   - `referrer` / `tests` can be junk fragments like "ing" or label text.
 *
 * Clean values are stored at import time; missing suburb/state/postcode are
 * filled from a well-formed `address_full` ending when possible.
 */

const LABEL_RE =
  /\b(medicare|patient|address|dob|date of birth|copy|details|patient id|first name|last name|surname|given name|title|ws)\b/i;
const JUNK_VALUES = new Set([
  '',
  'ing',
  'n/a',
  'na',
  'nil',
  'none',
  'null',
  'unknown',
  'not available',
  'not recorded',
  'details',
  'patient',
  'copy',
  'ws',
  '-',
  '--',
  '—',
]);

function normalizeSpace(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Clean `address_full`; returns '' when the value is a label/artifact fragment. */
export function cleanMedicareAddress(raw: unknown): string {
  const s = normalizeSpace(raw);
  if (!s || s.length < 5) return '';
  if (LABEL_RE.test(s) || /\bmedicare\s*:/i.test(s)) return '';
  return s;
}

/**
 * Clean a short free-text field (`referrer`, `tests`, `diagnoses`). Returns ''
 * for empty, too-short, label-only or known junk fragments (e.g. "ing").
 */
export function cleanMedicareFreeText(raw: unknown): string {
  const s = normalizeSpace(raw);
  if (!s || s.length < 4) return '';
  if (JUNK_VALUES.has(s.toLowerCase())) return '';
  if (LABEL_RE.test(s)) return '';
  return s;
}

/** Title-case an ALL-CAPS location token run while preserving mixed-case text. */
function displaySuburb(value: string): string {
  const s = normalizeSpace(value);
  if (!s) return '';
  if (s !== s.toUpperCase()) return s;
  return s
    .split(/(\s+)/)
    .map((part) => {
      if (!part || /^\s+$/.test(part)) return part;
      return part
        .split(/(['\-])/)
        .map((seg) => (seg.length > 1 ? seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase() : seg.toUpperCase()))
        .join('');
    })
    .join('');
}

export interface MedicareAddressLocation {
  suburb?: string;
  state?: string;
  postcode?: string;
}

/**
 * Extract suburb/state/postcode from an Australian address ending in e.g.
 * "..., Singleton NSW 2330" (or "... NSW 2330"). Returns {} when no match.
 */
export function parseMedicareAddressLocation(raw: unknown): MedicareAddressLocation {
  const s = normalizeSpace(raw);
  if (!s) return {};
  const m = /\b(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\s*,?\s*(\d{4})\b/i.exec(s);
  if (!m) return {};
  const out: MedicareAddressLocation = {
    state: m[1].toUpperCase(),
    postcode: m[2],
  };
  const before = s
    .slice(0, m.index)
    .replace(/[,;\s]+$/g, '')
    .trim();
  if (before) {
    const segments = before
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    if (last && /^[A-Za-z][A-Za-z'’\- ]{1,39}$/.test(last) && !/\d/.test(last)) {
      out.suburb = displaySuburb(last);
    }
  }
  return out;
}
