/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Afterpay eligibility for a Medicare record, shared by the Medicare detail UI.
 *
 * The server (`markMedicareAfterpayUsed` / `pickRandomValidMedicarePatient`) is
 * authoritative: a record can be marked only when it is listed (complete + valid
 * unexpired expiry) and checksum-verified (`medicare_valid = 1`). The UI uses this
 * helper so it never offers the "Mark as used for Afterpay" action for a row the
 * API would reject.
 */

import { displayExpiry, isExpiredMonth } from './medicareExpiry.ts';

export type MedicareAfterpayEligibility =
  | 'used'
  | 'eligible'
  | 'checksum_unverified'
  | 'expiry_invalid';

export interface MedicareAfterpayCandidate {
  medicare_valid?: string | number | null;
  expiry_best_date?: string | null;
  afterpay_used?: boolean;
}

export function medicareAfterpayEligibility(
  row: MedicareAfterpayCandidate,
  today = new Date(),
): MedicareAfterpayEligibility {
  if (row.afterpay_used) return 'used';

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
