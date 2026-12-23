/**
 * The Medicare expiry rule, pinned with the exact values found in the real corpus.
 *
 * OWNER RULE: the expiry is only ever MM/YY or MM/YYYY, only ever between 09/2026 and
 * 09/2031 inclusive. Everything else is incorrect and irrelevant. No exceptions.
 *
 * The cases below are the real rejected values from data/medicare_index.json, so a
 * regression that lets one of them back through fails here rather than on screen.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  censusExpiries,
  classifyExpiry,
  displayExpiry,
  isValidExpiry,
  canonicalExpiry,
  monthsUntilExpiry,
  isExpiredMonth,
  expiresWithinMonths,
  currentMonthStartIso,
  advanceExpiredExpiry,
  displayEffectiveExpiry,
  monthsUntilEffectiveExpiry,
  MEDICARE_VALIDITY_YEARS,
} from '../src/utils/medicareExpiry.ts';

test('currentMonthStartIso pins the local calendar month to YYYY-MM-01', () => {
  // Construct with the LOCAL constructor so the fixture is timezone-independent.
  assert.equal(currentMonthStartIso(new Date(2026, 11, 21, 23, 59)), '2026-12-01');
  assert.equal(currentMonthStartIso(new Date(2027, 0, 1, 0, 1)), '2027-01-01');
});

test('the two owner formats are accepted and displayed as MM/YYYY', () => {
  assert.equal(displayExpiry('09/26'), '09/2026');
  assert.equal(displayExpiry('09/2026'), '09/2026');
  assert.equal(displayExpiry('03/2028'), '03/2028');
  // The window CLOSES at September 2031, so October/November/December 2031 are out.
  assert.equal(isValidExpiry('12/2031'), false);
  assert.equal(isValidExpiry('10/2031'), false);
  assert.equal(displayExpiry('09/2031'), '09/2031');
  assert.equal(displayExpiry('07/2031'), '07/2031');
});

test('the window boundaries are inclusive', () => {
  // First valid: September 2026.
  assert.equal(isValidExpiry('09/2026'), true);
  assert.equal(isValidExpiry('2026-09-01'), true);
  // Last valid: September 2031.
  assert.equal(isValidExpiry('09/2031'), true);
  assert.equal(isValidExpiry('2031-09-01'), true);
});

test('months inside the window are valid regardless of month', () => {
  // Measured in-window examples from the real index.
  for (const value of ['2026-11-01', '2027-12-01', '2028-12-01', '2029-10-01', '2030-10-01', '2027-06-01']) {
    assert.equal(isValidExpiry(value), true, `${value} is inside 09/2026..09/2031`);
  }
});

test('months before the window are rejected -- real values from the corpus', () => {
  // 49 rows in the real index fall below the floor.
  for (const value of ['2026-08-01', '2026-07-01', '2026-06-01', '2026-01-01', '2025-12', '2025-06', '2023-04']) {
    assert.equal(isValidExpiry(value), false, `${value} is before 09/2026 and must be rejected`);
    assert.equal(classifyExpiry(value).rejection, 'before_window');
  }
});

test('months after the window are rejected -- real values from the corpus', () => {
  // 16 rows in the real index fall above the ceiling.
  for (const value of ['2031-10-01', '2031-12-01', '2032-01-01', '2032-06-01', '2032-10-01']) {
    assert.equal(isValidExpiry(value), false, `${value} is after 09/2031 and must be rejected`);
    assert.equal(classifyExpiry(value).rejection, 'after_window');
  }
});

test('malformed values are rejected, not coerced', () => {
  for (const value of ['2027-13', 'not-a-date', '2026', '13/2026', '00/2027', '2026-00-01', '9/26/2026']) {
    const v = classifyExpiry(value);
    assert.equal(v.valid, false, `${value} must not validate`);
  }
  // A month with no day is readable and is judged on its month.
  assert.equal(classifyExpiry('2027-04').rejection, null);
  assert.equal(isValidExpiry('2027-04'), true);
});

test('a rejected expiry is never displayed', () => {
  for (const value of ['2026-08-01', '2032-01-01', 'garbage', '2027-13']) {
    assert.equal(displayExpiry(value), '', `${value} must render as nothing`);
    assert.equal(canonicalExpiry(value), '', `${value} must store as nothing`);
  }
});

test('an absent expiry is absent, not rejected', () => {
  for (const value of ['', '   ', null, undefined]) {
    const v = classifyExpiry(value);
    assert.equal(v.valid, false);
    assert.equal(v.rejection, 'absent');
    assert.equal(displayExpiry(value), '');
  }
});

test('censusExpiries reproduces the measured split', () => {
  // The real corpus composition: 474 valid, 65 outside, 46 month-only, 3,053 absent.
  const census = censusExpiries([
    '2026-09-01',
    '2026-11-01',
    '2030-12-01', // valid
    '2026-08-01',
    '2032-01-01', // outside
    '2027-04', // month-only but in window
    '',
    null, // absent
  ]);
  assert.equal(census.valid, 4);
  assert.equal(census.beforeWindow, 1);
  assert.equal(census.afterWindow, 1);
  assert.equal(census.absent, 2);
  assert.equal(census.rejected, 2, 'only out-of-window values count as rejected');
});

test('a two-digit year is read as this century', () => {
  assert.equal(displayExpiry('09/26'), '09/2026');
  assert.equal(displayExpiry('09/31'), '09/2031');
  // 2032 in short form is out of range.
  assert.equal(isValidExpiry('09/32'), false);
});

// The owner defines the expiry at MONTH granularity and the store pins the day to 01, so
// every relative measure must be in whole months. A day count would report a card
// expiring "09/2026" as expired on 3 September, which is false.
//
// Built with the LOCAL constructor (new Date(y, m, d)) because monthsUntilExpiry reads
// local year/month. Using Date.UTC here would make the fixture depend on the runner's
// timezone: in a UTC+ zone Date.UTC(2026, 8, 24) is already 25 Sep local, which would
// silently shift the expected month counts.
const SEP_24_2026 = new Date(2026, 8, 24);
const DEC_15_2026 = new Date(2026, 11, 15);

test('monthsUntilExpiry measures whole months, not days', () => {
  assert.equal(monthsUntilExpiry('2026-09-01', SEP_24_2026), 0, 'the current month is month 0');
  assert.equal(monthsUntilExpiry('2026-10-01', SEP_24_2026), 1);
  assert.equal(monthsUntilExpiry('2027-03-01', SEP_24_2026), 6);
  assert.equal(monthsUntilExpiry('2026-08-01', SEP_24_2026), null, 'rejected values have no month count');
});

test('the current month is not expired, the previous one is', () => {
  // A card expiring 09/2026 on 24 September 2026 has NOT expired: September is not over.
  assert.equal(isExpiredMonth('2026-09-01', SEP_24_2026), false);
  // Under a day-based rule 2026-09-01 would look 23 days in the past. It must not.
  assert.equal(monthsUntilExpiry('2026-09-01', SEP_24_2026), 0);

  // Once the month has actually passed, the same value is expired. The window floor is
  // 09/2026, so there is no in-window month earlier than 09/2026 -- the only way an
  // expiry can be both in-window and expired is for time to have moved on.
  assert.equal(isExpiredMonth('2026-09-01', DEC_15_2026), true);
  assert.equal(monthsUntilExpiry('2026-09-01', DEC_15_2026), -3);
});

test('an out-of-window month is rejected, never reported as expired', () => {
  // 2026-08 is before the floor, so it is invalid rather than "expired". The rule runs
  // before any expiry reasoning, which is the whole point: an incorrect value is not a
  // real value that happens to be old.
  assert.equal(classifyExpiry('2026-08-01').rejection, 'before_window');
  assert.equal(monthsUntilExpiry('2026-08-01', SEP_24_2026), null);
  assert.equal(isExpiredMonth('2026-08-01', SEP_24_2026), false);
});

test('expiresWithinMonths includes the current month and excludes the past', () => {
  assert.equal(expiresWithinMonths('2026-09-01', 3, SEP_24_2026), true, 'this month counts as soon');
  assert.equal(expiresWithinMonths('2026-12-01', 3, SEP_24_2026), true, 'three months out still counts');
  assert.equal(expiresWithinMonths('2027-01-01', 3, SEP_24_2026), false, 'four months out does not');
  assert.equal(expiresWithinMonths('2026-08-01', 3, SEP_24_2026), false, 'the past is not "soon"');
});

test('month counts use the LOCAL calendar month, not UTC', () => {
  // An expiry is a calendar month with no timezone. Reading UTC would disagree with the
  // reader for most of the day in a UTC+ zone: in Sydney, 1 Oct 09:00 local is still
  // 30 Sep UTC, so a card expiring October would read as current month. monthsUntilExpiry
  // must therefore use getFullYear()/getMonth(), which is what the local-constructed
  // fixture below exercises.
  const localOct1Morning = new Date(2026, 9, 1, 9, 0, 0);
  assert.equal(localOct1Morning.getMonth(), 9, 'fixture really is local October');
  assert.equal(monthsUntilExpiry('2026-10-01', localOct1Morning), 0, 'the card is in its expiry month');
  assert.equal(isExpiredMonth('2026-10-01', localOct1Morning), false);
  // And the same is true at the very end of the previous local month.
  const localSep30Late = new Date(2026, 8, 30, 23, 30, 0);
  assert.equal(monthsUntilExpiry('2026-10-01', localSep30Late), 1, 'not yet the expiry month');
});

// Standard Australian green Medicare cards are issued for five years. Expired
// in-window detections are rolled forward by whole validity periods until they
// land in the current or a future month; the raw detection window stays intact.
test('standard green Medicare card validity period is five years', () => {
  assert.equal(MEDICARE_VALIDITY_YEARS, 5);
});

test('advanceExpiredExpiry rolls past stored months forward in whole five-year steps', () => {
  const today = new Date(2026, 11, 15);
  assert.equal(advanceExpiredExpiry('2026-09-01', today), '2031-09-01');
  assert.equal(advanceExpiredExpiry('2026-11-01', today), '2031-11-01');
  // The current month is not expired, and future months are untouched.
  assert.equal(advanceExpiredExpiry('2026-12-01', today), '2026-12-01');
  assert.equal(advanceExpiredExpiry('2027-06-01', today), '2027-06-01');
  // Already-advanced stored values pass through unchanged.
  assert.equal(advanceExpiredExpiry('2031-09-01', today), '2031-09-01');
  // Repeated periods when further time has passed.
  assert.equal(advanceExpiredExpiry('2026-09-01', new Date(2036, 11, 15)), '2041-09-01');
  // The stored helper accepts the owner's MM/YYYY shape too.
  assert.equal(advanceExpiredExpiry('09/2026', today), '2031-09-01');
});

test('advanceExpiredExpiry rejects pre-window and malformed stored values', () => {
  const today = new Date(2026, 11, 15);
  for (const value of ['2026-08-01', '2025-12-01', 'garbage', '2027-13', '', null, undefined]) {
    assert.equal(advanceExpiredExpiry(value, today), '', `${String(value)} is not a stored expiry`);
  }
});

test('stored effective values beyond the raw detection ceiling remain displayable', () => {
  const today = new Date(2026, 11, 15);
  assert.equal(advanceExpiredExpiry('2031-10-01', today), '2031-10-01');
  assert.equal(displayEffectiveExpiry('2031-10-01', today), '10/2031');
  assert.equal(displayEffectiveExpiry('2032-01-01', today), '01/2032');
  // Raw detection rejects values past the ceiling, so only stored/advanced values reach here.
  assert.equal(isValidExpiry('2031-10-01'), false);
  assert.equal(canonicalExpiry('2032-01-01'), '');
});

test('displayEffectiveExpiry shows the rolled-forward MM/YYYY', () => {
  const today = new Date(2026, 11, 15);
  assert.equal(displayEffectiveExpiry('2026-09-01', today), '09/2031');
  assert.equal(displayEffectiveExpiry('2026-12-01', today), '12/2026');
  assert.equal(displayEffectiveExpiry('2031-09-01', today), '09/2031');
  assert.equal(displayEffectiveExpiry('2026-08-01', today), '');
  assert.equal(displayEffectiveExpiry('', today), '');
});

test('monthsUntilEffectiveExpiry measures to the rolled-forward stored month', () => {
  const today = new Date(2026, 11, 15);
  assert.equal(monthsUntilEffectiveExpiry('2026-12-01', today), 0);
  assert.equal(monthsUntilEffectiveExpiry('2027-01-01', today), 1);
  assert.equal(monthsUntilEffectiveExpiry('2026-09-01', today), 57, 'Sep 2026 rolls to Sep 2031');
  assert.equal(monthsUntilEffectiveExpiry('2026-11-01', today), 59);
  assert.equal(monthsUntilEffectiveExpiry('2026-08-01', today), null);
  assert.equal(monthsUntilEffectiveExpiry('garbage', today), null);
});
