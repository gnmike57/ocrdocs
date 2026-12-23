/**
 * UI detail action eligibility for Afterpay must match the server-side rule:
 * the generator emits strict-eligible rows first and falls through to every
 * remaining retained unused profile, so any retained row is markable and only
 * marked rows or non-retained candidates are excluded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRetainedMedicareCandidate,
  medicareAfterpayEligibility,
} from '../src/utils/medicareAfterpay.ts';

const TODAY = new Date(2026, 11, 22);

const COMPLETE = {
  full_name: 'Test Complete',
  name_status: 'ok',
  medicare_number: '2123456701',
  dob_iso: '1980-01-01',
  medicare_valid: 1,
  expiry_best_date: '2027-01-01',
};

const PARTIAL = {
  full_name: 'Test Partial',
  name_status: 'form_label',
  medicare_number: '2123456702',
  dob_iso: '',
  medicare_valid: 0,
  expiry_tokens: '09/2027',
  expiry_best_date: '2027-09-01',
};

test('every retained unused profile is eligible to mark', () => {
  assert.equal(medicareAfterpayEligibility(COMPLETE, TODAY), 'eligible');
  // Partial but retained: Medicare number + name clue + any expiry token.
  assert.equal(medicareAfterpayEligibility(PARTIAL, TODAY), 'eligible');
  // Retained through an email clue alone.
  assert.equal(
    medicareAfterpayEligibility(
      {
        name_status: 'missing',
        full_name: '',
        email: 'fixture@example.test',
        medicare_number: '2123456703',
        expiry_tokens: '09/2027',
      },
      TODAY,
    ),
    'eligible',
  );
  // Checksum-failed, expired and no-expiry rows stay markable from the fallback pool.
  assert.equal(medicareAfterpayEligibility({ ...COMPLETE, medicare_valid: 0 }, TODAY), 'eligible');
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: '2026-09-01' }, TODAY),
    'eligible',
  );
  assert.equal(medicareAfterpayEligibility({ ...COMPLETE, expiry_best_date: '' }, TODAY), 'eligible');
  // Already-used wins over every other state (the detail view shows the used badge).
  assert.equal(
    medicareAfterpayEligibility({ ...COMPLETE, afterpay_used: true }, TODAY),
    'used',
  );
  // Even a non-retained record that carries a legacy used mark shows used.
  assert.equal(
    medicareAfterpayEligibility(
      { medicare_valid: 0, expiry_best_date: '', name_status: 'missing', afterpay_used: true },
      TODAY,
    ),
    'used',
  );
});

test('non-retained candidates are not markable', () => {
  const nonRetained = [
    null,
    undefined,
    {},
    { medicare_valid: 1, expiry_best_date: '2027-01-01' },
    { ...COMPLETE, medicare_number: '' },
    { ...COMPLETE, medicare_number: '   ' },
    { ...COMPLETE, medicare_number: null },
    { ...COMPLETE, dob_iso: '' },
    { ...COMPLETE, dob_iso: undefined },
    { ...COMPLETE, full_name: '' },
    { ...COMPLETE, full_name: null },
    { ...COMPLETE, name_status: 'form_label' },
    { ...COMPLETE, name_status: 'missing' },
    { ...COMPLETE, name_status: 'suspect' },
    { ...COMPLETE, name_status: '' },
    { ...COMPLETE, name_status: undefined },
    // Partial-shaped rows missing one of the three retention signals.
    { ...PARTIAL, medicare_number: '' },
    { ...PARTIAL, expiry_tokens: '' },
    { ...PARTIAL, expiry_tokens: '   ' },
    {
      ...PARTIAL,
      full_name: '',
      name_display: '',
      title: '',
      surname: '',
      given_name: '',
      middle_names: '',
      email: '',
    },
  ];
  for (const candidate of nonRetained) {
    assert.equal(
      medicareAfterpayEligibility(candidate, TODAY),
      'incomplete',
      `non-retained candidate ${JSON.stringify(candidate)} must not offer the mark action`,
    );
    assert.equal(isRetainedMedicareCandidate(candidate), false);
  }
});

test('isRetainedMedicareCandidate mirrors complete-or-useful-partial retention', () => {
  assert.equal(isRetainedMedicareCandidate(COMPLETE), true);
  assert.equal(isRetainedMedicareCandidate(PARTIAL), true);
  assert.equal(isRetainedMedicareCandidate({ ...COMPLETE, medicare_valid: 0 }), true);
  assert.equal(isRetainedMedicareCandidate({ ...COMPLETE, expiry_best_date: '' }), true);
  assert.equal(
    isRetainedMedicareCandidate({ ...PARTIAL, full_name: 'Mrs Test', name_status: 'ok' }),
    true,
  );
});
