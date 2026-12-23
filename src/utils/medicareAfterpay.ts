/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Afterpay eligibility for a Medicare record, shared by the Medicare detail UI.
 *
 * The server (`markMedicareAfterpayUsed` / `pickRandomValidMedicarePatient`) is
 * authoritative: a record can be marked only when it is complete (Medicare number,
 * DOB and usable cleaned full name), checksum-verified (`medicare_valid = 1`) and
 * carries a valid unexpired expiry. The UI uses this helper so it never offers the
 * "Mark as used for Afterpay" action for a row the API would reject.
 */

import { displayExpiry, isExpiredMonth } from './medicareExpiry.ts';

export type MedicareAfterpayEligibility =
  | 'used'
  | 'eligible'
  | 'incomplete'
  | 'checksum_unverified'
  | 'expiry_invalid';

export interface MedicareAfterpayCandidate {
  medicare_valid?: string | number | null;
  expiry_best_date?: string | null;
  afterpay_used?: boolean;
  full_name?: string | null;
  name_status?: string | null;
  medicare_number?: string | null;
  dob_iso?: string | null;
}

function nonEmpty(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

export function medicareAfterpayEligibility(
  row: MedicareAfterpayCandidate,
  today = new Date(),
): MedicareAfterpayEligibility {
  if (row.afterpay_used) return 'used';

  const complete =
    String(row.name_status ?? '') === 'ok' &&
    nonEmpty(row.full_name) &&
    nonEmpty(row.medicare_number) &&
    nonEmpty(row.dob_iso);
  if (!complete) return 'incomplete';

  const validValue = row.medicare_valid;
  const checksumVerified =
    validValue !== null &&
    validValue !== undefined &&
    String(validValue).trim() !== '' &&
    Number(validValue) === 1;
  if (!checksumVerified) return 'checksum_unverified';

  const expiry = String(row.expiry_best_date ?? '').trim();
  if (!displayExpiry(expiry) || isExpiredMonth(expiry, today)) return 'expiry_invalid';

  return 'eligible';
}
