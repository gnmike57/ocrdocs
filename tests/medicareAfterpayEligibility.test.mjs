/**
 * UI detail action eligibility for Afterpay must match the server-side rule:
 * complete + checksum-verified + valid unexpired expiry + not already used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { medicareAfterpayEligibility } from '../src/utils/medicareAfterpay.ts';

const TODAY = new Date(2026, 11, 22);

test('only checksum-verified, unexpired, unused records are eligible to mark', () => {
  assert.equal(
    medicareAfterpayEligibility({ medicare_valid: 1, expiry_best_date: '2027-01-01' }, TODAY),
    'eligible',
  );
  // Current month expiry is not expired at month granularity.
  assert.equal(
    medicareAfterpayEligibility({ medicare_valid: 1, expiry_best_date: '2026-12-01' }, TODAY),
    'eligible',
  );
  // Already-used wins over every other state (the detail view shows the used badge).
  assert.equal(
    medicareAfterpayEligibility(
      { medicare_valid: 1, expiry_best_date: '2027-01-01', afterpay_used: true },
      TODAY,
    ),
    'used',
  );
});

test('checksum-failed, unchecked and missing checksum values are not markable', () => {
  for (const value of [0, '0', null, undefined, '', 'unchecked']) {
    assert.equal(
      medicareAfterpayEligibility({ medicare_valid: value, expiry_best_date: '2027-01-01' }, TODAY),
      'checksum_unverified',
      `medicare_valid=${JSON.stringify(value)} must not offer the mark action`,
    );
  }
});

test('expired and invalid expiries are not markable', () => {
  assert.equal(
    medicareAfterpayEligibility({ medicare_valid: 1, expiry_best_date: '2026-11-01' }, TODAY),
    'expiry_invalid',
  );
  assert.equal(
    medicareAfterpayEligibility({ medicare_valid: 1, expiry_best_date: '' }, TODAY),
    'expiry_invalid',
  );
  assert.equal(
    medicareAfterpayEligibility({ medicare_valid: 1, expiry_best_date: 'not-a-date' }, TODAY),
    'expiry_invalid',
  );
});
