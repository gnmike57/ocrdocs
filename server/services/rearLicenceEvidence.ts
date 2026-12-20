/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Evidence read from a REAR-side driver-licence card crop.
 *
 * `placeRears` links a rear card to a profile by comparing keys with the
 * fronts' latest extraction. Until now every key came from the whole-page OCR
 * of the page the rear sat on, which is wrong on mixed pages (front + rear on
 * one page) and misses the prominent month/year mark printed on Victorian
 * licence backs (`MM-YY`, e.g. `03-99`). The scanner's evidence pass writes
 * an `extractedFields` object on each sidecar row (see
 * `llamaparse_bulk/extract_rear_licences.py` + `scripts/backfill_rear_evidence.py`);
 * this module validates that object and offers deterministic parsers for both
 * the full expiry date and the month/year mark so the server never trusts an
 * unvalidated string.
 */

/** Normalised evidence from the rear card itself (all fields optional). */
export interface RearEvidence {
  /** Canonical expiry `YYYYMMDD` when the rear printed a full date. */
  expiryFull?: string;
  /** Month 1-12 of the large `MM-YY` / `MM-YYYY` expiry mark. */
  expiryMonth?: number;
  /** 4-digit year of the large `MM-YY` mark (pivot 30: 00-29 -> 2000s, 30-99 -> 1900s). */
  expiryYear?: number;
  /** Licence number as read (may be formatted); empty when absent. */
  licenceNumber?: string;
  /** Card number as read (may be formatted); empty when absent. */
  cardNumber?: string;
  familyName?: string;
  givenName?: string;
  /** Canonical DOB `YYYYMMDD` when the rear printed a full birth date. */
  dob?: string;
  state?: string;
  /** Which parser produced this object: `model`, `parser` or `mixed`. */
  source?: string;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isRealDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function expandTwoDigitYear(twoDigit: string): number {
  const value = Number(twoDigit);
  return value < 30 ? 2000 + value : 1900 + value;
}

/**
 * Parse a full expiry / DOB date the rear card printed. Returns `YYYYMMDD` or
 * ''. Accepts the same shapes as `dobKey.ts` (`DD-MM-YYYY`, `DD/MM/YY`,
 * `DD MON YYYY`, `YYYY-MM-DD`, compact `DDMONYYYY`) and the space-less
 * separators the big back marking sometimes uses (`DD.MM.YYYY`).
 */
export function parseFullDate(raw: string | null | undefined): string {
  const value = (raw || '').trim();
  if (!value) return '';

  // Canonical compact form already emitted by the backfill script (`YYYYMMDD`).
  const compact = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    const year = Number(compact[1]);
    const month = Number(compact[2]);
    const day = Number(compact[3]);
    return isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }

  let m = value.match(/^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4})$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = Number(m[3]);
    if (isRealDate(year, month, day)) return `${year}${pad2(month)}${pad2(day)}`;
    // Ambiguous day/month order (both <= 12): accept the day-first reading only.
    if (day <= 12 && isRealDate(year, day, month)) return `${year}${pad2(day)}${pad2(month)}`;
    return '';
  }
  m = value.match(/^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})$/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }
  m = value.match(/^(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{2})$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = expandTwoDigitYear(m[3]);
    if (isRealDate(year, month, day)) return `${year}${pad2(month)}${pad2(day)}`;
    if (day <= 12 && isRealDate(year, day, month)) return `${year}${pad2(day)}${pad2(month)}`;
    return '';
  }
  m = value.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/);
  if (m) {
    const month = MONTHS[m[2].toLowerCase()];
    const day = Number(m[1]);
    const year = Number(m[3]);
    return month && isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }
  m = value.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{2})$/);
  if (m) {
    const month = MONTHS[m[2].toLowerCase()];
    const day = Number(m[1]);
    const year = expandTwoDigitYear(m[3]);
    return month && isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }
  m = value.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    const day = Number(m[2]);
    const year = Number(m[3]);
    return month && isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }
  m = value.match(/^(\d{1,2})([A-Za-z]{3,9})\.?(\d{4})$/);
  if (m) {
    const day = Number(m[1]);
    const month = MONTHS[m[2].toLowerCase()];
    const year = Number(m[3]);
    return month && isRealDate(year, month, day) ? `${year}${pad2(month)}${pad2(day)}` : '';
  }
  return '';
}

/**
 * Parse the large `MM-YY` / `MM-YYYY` expiry mark printed on the back of an
 * Australian (Victorian) licence. Returns `{ month, year }` when the value is
 * a valid month/year, otherwise `null`. A full date is NOT a month/year mark.
 */
export function parseMonthYear(raw: string | null | undefined): { month: number; year: number } | null {
  const value = (raw || '').trim();
  if (!value) return null;
  let m = value.match(/^(\d{1,2})\s*[-/.\s]\s*(\d{2}|\d{4})$/);
  if (m) {
    const month = Number(m[1]);
    const year = m[2].length === 2 ? expandTwoDigitYear(m[2]) : Number(m[2]);
    if (month >= 1 && month <= 12 && year >= 1900 && year <= 2100) return { month, year };
    return null;
  }
  m = value.match(/^([A-Za-z]{3,9})\.?\s*[-/.\s]?\s*(\d{4})$/);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    const year = Number(m[2]);
    if (month && year >= 1900 && year <= 2100) return { month, year };
  }
  return null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d{1,4}$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Validate a sidecar `extractedFields` object (or a `RearEvidence` already in
 * the sidecar) into a clean RearEvidence. Unknown/invalid fields are dropped;
 * a month/year pair is only kept when both parts are valid.
 */
export function normaliseRearEvidence(raw: unknown): RearEvidence | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const out: RearEvidence = {};
  const expiryRaw = asString(obj.expiryFull) || asString(obj.expiry);
  if (expiryRaw) {
    const full = parseFullDate(expiryRaw);
    if (full) out.expiryFull = full;
    else {
      const my = parseMonthYear(expiryRaw);
      if (my) {
        out.expiryMonth = my.month;
        out.expiryYear = my.year;
      }
    }
  }
  const month = asInt(obj.expiryMonth);
  const yearRaw = obj.expiryYear;
  const year = typeof yearRaw === 'number' ? asInt(yearRaw) : yearRaw ? asInt(yearRaw) : null;
  if (month !== null && month >= 1 && month <= 12 && year !== null) {
    const fullYear = year < 100 ? expandTwoDigitYear(String(year)) : year;
    if (fullYear >= 1900 && fullYear <= 2100) {
      out.expiryMonth = month;
      out.expiryYear = fullYear;
    }
  }
  const expiryMonthYearRaw = asString(obj.expiryMonthYear);
  if (expiryMonthYearRaw && out.expiryMonth === undefined) {
    const my = parseMonthYear(expiryMonthYearRaw);
    if (my) {
      out.expiryMonth = my.month;
      out.expiryYear = my.year;
    }
  }
  const licence = asString(obj.licenceNumber) || asString(obj.licence);
  if (licence) out.licenceNumber = licence;
  const card = asString(obj.cardNumber);
  if (card) out.cardNumber = card;
  const family = asString(obj.familyName);
  if (family) out.familyName = family;
  const given = asString(obj.givenName) || asString(obj.givenNames);
  if (given) out.givenName = given;
  const dobRaw = asString(obj.dob) || asString(obj.dobFull);
  if (dobRaw) {
    const dob = parseFullDate(dobRaw);
    if (dob) out.dob = dob;
  }
  const state = asString(obj.state);
  if (state) out.state = state;
  const source = asString(obj.source);
  if (source) out.source = source;
  if (
    out.expiryFull === undefined &&
    out.expiryMonth === undefined &&
    out.licenceNumber === undefined &&
    out.cardNumber === undefined &&
    out.familyName === undefined &&
    out.givenName === undefined &&
    out.dob === undefined &&
    out.state === undefined
  ) {
    return undefined;
  }
  return out;
}

/**
 * Deterministic fallback used by the backfill script when the model returned
 * nothing for a crop but the page extraction's expiry field is a month-year
 * shape or the raw OCR contains an `MM-YY` that matches the front's expiry.
 */
export function evidenceFromPageExpiry(expiry: string | null | undefined): RearEvidence | undefined {
  const full = parseFullDate(expiry);
  if (full) return { expiryFull: full, source: 'page' };
  const my = parseMonthYear(expiry);
  if (my) return { expiryMonth: my.month, expiryYear: my.year, source: 'page' };
  return undefined;
}
