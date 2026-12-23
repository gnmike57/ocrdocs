/**
 * UI detail action eligibility for Afterpay must match the server-side rule:
 * complete + checksum-verified + valid unexpired expiry + not already used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { medicareAfterpayEligibility } from '../src/utils/medicareAfterpay.ts';

const TODAY = new Date(2026, 11, 22);

const COMPLETE = {
  full_name: 'Test Complete',
  name_status: 'ok',
  medicare_number: '2123456701',
  dob_iso: '1980-01-01',
  medicare_valid: 1,
  expiry_best_date: '2027-01-01',
};

test('only complete, checksum-verified, unexpired, unused records are eligible to mark', () => {
  assert.equal(medicareAfterpayEligibility(COMPLETE, TODAY), 'eligible');
  // Current month expiry is not expired at month granularity.
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: '2026-12-01' }, TODAY),
    'eligible',
  );
  // Already-used wins over every other state (the detail view shows the used badge).
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, afterpay_used: true }, TODAY),
    'used',
  );
  // Even a partial or invalid record that carries a legacy used mark shows used.
  assert.equal(
    medicareAfterpayEligibility(
      { medicare_valid: 0, expiry_best_date: '', name_status: 'missing', afterpay_used: true },
      TODAY,
    ),
    'used',
  );
});

test('partial profiles and rows missing a complete name/DOB/Medicare number are not markable', () => {
  const partials = [
    { ...COMPLETE, medicare_number: '' },
    { ...COMPLETE, medicare_number: '   ' },
    { ...COMPLETE, dob_iso: '' },
    { ...COMPLETE, dob_iso: undefined },
    { ...COMPLETE, full_name: '' },
    { ...COMPLETE, full_name: null },
    { ...COMPLETE, name_status: 'form_label' },
    { ...COMPLETE, name_status: 'missing' },
    { ...COMPLETE, name_status: 'suspect' },
    { ...COMPLETE, name_status: '' },
    { ...COMPLETE, name_status: undefined },
    { medicare_valid: 1, expiry_best_date: '2027-01-01' },
  ];
  for (const candidate of partials) {
    assert.equal(
      medicareAfterpayEligibility(candidate, TODAY),
      'incomplete',
      `partial candidate ${JSON.stringify(candidate)} must not offer the mark action`,
    );
  }
});

test('checksum-failed, unchecked and missing checksum values are not markable', () => {
  for (const value of [0, '0', null, undefined, '', 'unchecked']) {
    assert.equal(
      medicareAfterpayEligibility({ ...COMPLETE, medicare_valid: value }, TODAY),
      'checksum_unverified',
      `medicare_valid=${JSON.stringify(value)} must not offer the mark action`,
    );
  }
});

test('expired and invalid expiries are not markable', () => {
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: '2026-11-01' }, TODAY),
    'expiry_invalid',
  );
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: '' }, TODAY),
    'expiry_invalid',
  );
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: 'not-a-date' }, TODAY),
    'expiry_invalid',
  );
});
