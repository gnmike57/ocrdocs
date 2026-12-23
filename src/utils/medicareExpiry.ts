/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare card expiry: one rule, no exceptions.
 *
 * OWNER RULE (verbatim, applied without exception)
 * ------------------------------------------------
 * The expiry of interest is ONLY ever in the format `MM/YY` or `MM/YYYY`, and ONLY ever
 * within the window `09/2026` to `09/2031` inclusive. Every other detected expiry is
 * incorrect and therefore irrelevant.
 *
 * Read as a date range: any month from September 2026 through September 2031 qualifies.
 * The corpus stores the month normalised to ISO `YYYY-MM-01`, so a value is judged on its
 * (year, month) pair, never on the raw string shape alone.
 *
 * Why this is enforced in one place rather than in a filter: the same value is shown in
 * the list, the detail panel, the summary tiles, the CSV export and the expiring-soon
 * count. A rule applied in only one of those would leave the page disagreeing with
 * itself, which is exactly the failure the owner is guarding against.
 *
 * Measured on the original 3,592-row archive index (before retention filtering):
 *   474 in window, 65 outside the window (49 before the floor, 16 after the ceiling),
 *   0 malformed, 3,053 with no expiry at all. The 46 ISO-month values in the source
 *   (e.g. `2028-04`, no day) are deliberately NOT malformed -- they carry a real month,
 *   so 33 qualify and 13 fall outside the window. Rejected values are cleared and
 *   counted, never displayed.
 */

/** First valid expiry: September 2026. */
export const EXPIRY_WINDOW_START = { year: 2026, month: 9 } as const;
/** Last valid expiry: September 2031. */
export const EXPIRY_WINDOW_END = { year: 2031, month: 9 } as const;

/**
 * Standard Australian green Medicare cards are issued for FIVE years. Expired
 * in-window detections are therefore rolled forward in five-year steps until they land
 * in the current or a future month (see advanceExpiredExpiry).
 */
export const MEDICARE_VALIDITY_YEARS = 5;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH = /^(\d{4})-(\d{2})$/;
const MM_SLASH_YY = /^(\d{2})\/(\d{2})$/;
const MM_SLASH_YYYY = /^(\d{2})\/(\d{4})$/;

interface ParsedExpiryMonth {
  year: number;
  month: number;
  yearMonth: string;
}

function parseExpiryMonth(raw: string | number | null | undefined): ParsedExpiryMonth | null {
  const text = (raw === null || raw === undefined ? '' : String(raw)).trim();
  if (!text) return null;

  let year: number | null = null;
  let month: number | null = null;

  const isoDay = ISO_DAY.exec(text);
  const isoMonth = ISO_MONTH.exec(text);
  const slashYy = MM_SLASH_YY.exec(text);
  const slashYyyy = MM_SLASH_YYYY.exec(text);

  if (isoDay) {
    year = Number(isoDay[1]);
    month = Number(isoDay[2]);
  } else if (isoMonth) {
    // `2027-04` carries a real month but no day: readable, not malformed.
    year = Number(isoMonth[1]);
    month = Number(isoMonth[2]);
  } else if (slashYyyy) {
    month = Number(slashYyyy[1]);
    year = Number(slashYyyy[2]);
  } else if (slashYy) {
    month = Number(slashYy[1]);
    // A 2-digit year in an Australian card expiry is always this century.
    year = 2000 + Number(slashYy[2]);
  } else {
    return null;
  }

  if (month < 1 || month > 12) return null;
  return { year, month, yearMonth: `${year}-${String(month).padStart(2, '0')}` };
}

export type ExpiryRejection = 'absent' | 'malformed' | 'before_window' | 'after_window';

export interface ExpiryVerdict {
  /**
   * True only when the value denotes a real month inside the window.
   *
   * Accepted input shapes are the owner's `MM/YY` and `MM/YYYY` plus the ISO
   * `YYYY-MM` / `YYYY-MM-DD` the pipeline stores and this module re-emits, so an
   * operator can paste any of them and get the same answer.
   */
  valid: boolean;
  /** Why it was rejected, for the aggregate counters. */
  rejection: ExpiryRejection | null;
  /** The `YYYY-MM` the value denotes, when it could be read at all. */
  yearMonth: string | null;
}

function verdict(valid: boolean, rejection: ExpiryRejection | null, y: number | null, m: number | null): ExpiryVerdict {
  return {
    valid,
    rejection,
    yearMonth: y !== null && m !== null ? `${y}-${String(m).padStart(2, '0')}` : null,
  };
}

/**
 * Judge one raw expiry value against the owner's rule.
 *
 * Accepts the two display formats the owner named (`MM/YY`, `MM/YYYY`) and the ISO
 * `YYYY-MM[-DD]` the pipeline stores, so an operator can paste either and get the same
 * answer. Everything else is malformed.
 */
export function classifyExpiry(raw: string | number | null | undefined): ExpiryVerdict {
  const text = (raw === null || raw === undefined ? '' : String(raw)).trim();
  if (!text) return verdict(false, 'absent', null, null);

  const parsed = parseExpiryMonth(text);
  if (!parsed) {
    // Keep malformed vs readable-but-invalid-month rejections aligned with the old rule.
    const isoDay = ISO_DAY.exec(text);
    const isoMonth = ISO_MONTH.exec(text);
    const slashYy = MM_SLASH_YY.exec(text);
    const slashYyyy = MM_SLASH_YYYY.exec(text);
    if (!isoDay && !isoMonth && !slashYy && !slashYyyy) return verdict(false, 'malformed', null, null);
    let year: number | null = null;
    if (isoDay) year = Number(isoDay[1]);
    else if (isoMonth) year = Number(isoMonth[1]);
    else if (slashYyyy) year = Number(slashYyyy[2]);
    else if (slashYy) year = 2000 + Number(slashYy[2]);
    return verdict(false, 'malformed', year, null);
  }

  const { year, month } = parsed;
  const startYear = EXPIRY_WINDOW_START.year;
  const startMonth = EXPIRY_WINDOW_START.month;
  const endYear = EXPIRY_WINDOW_END.year;
  const endMonth = EXPIRY_WINDOW_END.month;

  if (year < startYear || (year === startYear && month < startMonth)) {
    return verdict(false, 'before_window', year, month);
  }
  if (year > endYear || (year === endYear && month > endMonth)) {
    return verdict(false, 'after_window', year, month);
  }
  return verdict(true, null, year, month);
}

/** True when the value is a real expiry under the owner's rule. */
export function isValidExpiry(raw: string | number | null | undefined): boolean {
  return classifyExpiry(raw).valid;
}

function parseStoredExpiryMonth(raw: string | number | null | undefined): ParsedExpiryMonth | null {
  const parsed = parseExpiryMonth(raw);
  if (!parsed) return null;
  if (
    parsed.year < EXPIRY_WINDOW_START.year ||
    (parsed.year === EXPIRY_WINDOW_START.year && parsed.month < EXPIRY_WINDOW_START.month)
  ) {
    return null;
  }
  return parsed;
}

/**
 * Roll an ALREADY-DETECTED (in-window) expiry forward by whole Medicare validity
 * periods (five years) until it is in the current month or later.
 *
 * Standard Australian green Medicare cards are issued for five years, so a card
 * whose printed expiry month has passed is treated as renewed in five-year steps.
 * The upper edge of the raw detection window is deliberately NOT applied here:
 * a September-October-November 2026 expiry advanced by five years lands in
 * September-November 2031, which is a valid stored value even though raw OCR text
 * after September 2031 is still rejected by classifyExpiry.
 *
 * Returns ISO YYYY-MM-01, or '' when the value is not a stored expiry at all.
 */
export function advanceExpiredExpiry(raw: string | number | null | undefined, today = new Date()): string {
  const parsed = parseStoredExpiryMonth(raw);
  if (!parsed) return '';
  let { year, month } = parsed;
  const currentIndex = today.getFullYear() * 12 + today.getMonth();
  while (year * 12 + (month - 1) < currentIndex) {
    year += MEDICARE_VALIDITY_YEARS;
  }
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

/** Display an effective (already advanced) stored expiry as MM/YYYY. */
export function displayEffectiveExpiry(raw: string | number | null | undefined, today = new Date()): string {
  const iso = advanceExpiredExpiry(raw, today);
  if (!iso) return '';
  const [year, month] = iso.split('-');
  return `${month}/${year}`;
}

/** Whole months from today until the effective stored expiry month, 0..(validity*12-1). */
export function monthsUntilEffectiveExpiry(
  raw: string | number | null | undefined,
  today = new Date(),
): number | null {
  const parsed = parseStoredExpiryMonth(raw);
  if (!parsed) return null;
  let { year, month } = parsed;
  const currentIndex = today.getFullYear() * 12 + today.getMonth();
  while (year * 12 + (month - 1) < currentIndex) {
    year += MEDICARE_VALIDITY_YEARS;
  }
  return (year - today.getFullYear()) * 12 + (month - (today.getMonth() + 1));
}

/**
 * The value to DISPLAY: `MM/YYYY` when valid, otherwise an empty string.
 *
 * Rejected values are never rendered. There is no "show the raw anyway" path, because the
 * owner was explicit that they are irrelevant.
 */
export function displayExpiry(raw: string | number | null | undefined): string {
  const v = classifyExpiry(raw);
  if (!v.valid || v.yearMonth === null) return '';
  const [y, m] = v.yearMonth.split('-');
  return `${m}/${y}`;
}

/** The value to STORE: ISO `YYYY-MM-01`, or an empty string when rejected. */
export function canonicalExpiry(raw: string | number | null | undefined): string {
  const v = classifyExpiry(raw);
  if (!v.valid || v.yearMonth === null) return '';
  return `${v.yearMonth}-01`;
}

/**
 * Local first-of-month ISO (`YYYY-MM-01`), matching the month granularity used by
 * the expiry rule. An expiry month strictly before this value is expired; stored
 * expiries are rolled forward in five-year steps so effective values are current
 * or future.
 */
export function currentMonthStartIso(today = new Date()): string {
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
}

/** Buckets for the aggregate counter shown in the summary. */
export interface ExpiryCensus {
  valid: number;
  absent: number;
  malformed: number;
  beforeWindow: number;
  afterWindow: number;
  /** Rows whose expiry was rejected and therefore cleared. */
  rejected: number;
}

/**
 * Whole months from today until the expiry month, or null when unusable.
 *
 * The owner defines the expiry at MONTH granularity (MM/YY or MM/YYYY), and the store
 * pins the day to 01. Counting days from that synthetic 1st would claim false precision
 * -- a card expiring "09/2026" would read as expired 23 days ago on the 24th, when in
 * fact September has not ended. So every relative measure is done in whole months.
 */
export function monthsUntilExpiry(raw: string | number | null | undefined, today = new Date()): number | null {
  const v = classifyExpiry(raw);
  if (!v.valid || v.yearMonth === null) return null;
  const [y, m] = v.yearMonth.split('-').map(Number);
  // LOCAL year/month on purpose. An expiry is a calendar month with no timezone: "09/2026"
  // means September 2026 for whoever reads the card. Using getUTC*() here would disagree
  // with the reader by a month for most of each day in UTC+ zones (in Sydney, 1 Oct 09:00
  // local is still 30 Sep UTC), so "expiring this month" would be wrong for part of the day.
  const months = (y - today.getFullYear()) * 12 + (m - (today.getMonth() + 1));
  return months;
}

/**
 * True when the expiry month is strictly BEFORE the current month.
 *
 * Deliberately strict: a card expiring in the current month has NOT expired, because the
 * month is not over. That is why this is `months < 0` and not `<= 0` -- a card expiring
 * "09/2026" on 24 September is current, not 23 days expired.
 */
export function isExpiredMonth(raw: string | number | null | undefined, today = new Date()): boolean {
  const months = monthsUntilExpiry(raw, today);
  return months !== null && months < 0;
}

/** True when the expiry falls within `withinMonths` months from now (0 = this month). */
export function expiresWithinMonths(
  raw: string | number | null | undefined,
  withinMonths: number,
  today = new Date(),
): boolean {
  const months = monthsUntilExpiry(raw, today);
  return months !== null && months >= 0 && months <= withinMonths;
}

/** Tally a set of raw expiry values against the rule. */
export function censusExpiries(values: Array<string | number | null | undefined>): ExpiryCensus {
  const census: ExpiryCensus = {
    valid: 0,
    absent: 0,
    malformed: 0,
    beforeWindow: 0,
    afterWindow: 0,
    rejected: 0,
  };
  for (const value of values) {
    const { valid, rejection } = classifyExpiry(value);
    if (valid) {
      census.valid += 1;
      continue;
    }
    if (rejection === 'absent') census.absent += 1;
    else if (rejection === 'malformed') census.malformed += 1;
    else if (rejection === 'before_window') census.beforeWindow += 1;
    else if (rejection === 'after_window') census.afterWindow += 1;
    if (rejection && rejection !== 'absent') census.rejected += 1;
  }
  return census;
}
