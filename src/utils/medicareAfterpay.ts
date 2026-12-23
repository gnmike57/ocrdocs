/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Afterpay eligibility for a Medicare record, shared by the Medicare detail UI.
 *
 * The server (`markMedicareAfterpayUsed` / `pickNextValidMedicarePatient`) is
 * authoritative: the generator emits strict-eligible rows (complete, checksum-
 * verified, valid effective expiry) first, then falls through to every remaining
 * retained unused profile in quality/completeness order. Any retained unused row
 * can therefore be marked for Afterpay; only marked rows and non-retained
 * candidates are not offered the "Mark as used for Afterpay" action.
 */

export type MedicareAfterpayEligibility = 'used' | 'eligible' | 'incomplete';

export interface MedicareAfterpayCandidate {
  medicare_valid?: string | number | null;
  expiry_best_date?: string | null;
  expiry_tokens?: string | null;
  afterpay_used?: boolean;
  full_name?: string | null;
  name_display?: string | null;
  name_status?: string | null;
  title?: string | null;
  surname?: string | null;
  given_name?: string | null;
  middle_names?: string | null;
  email?: string | null;
  medicare_number?: string | null;
  dob_iso?: string | null;
}

function nonEmpty(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

/** Mirrors the server's retained-row predicate over one served patient row. */
export function isRetainedMedicareCandidate(row: MedicareAfterpayCandidate | null | undefined): boolean {
  if (!row) return false;

  const complete =
    nonEmpty(row.medicare_number) &&
    nonEmpty(row.dob_iso) &&
    String(row.name_status ?? '') === 'ok' &&
    nonEmpty(row.full_name);
  if (complete) return true;

  const hasNameClue = [
    row.full_name,
    row.name_display,
    row.title,
    row.surname,
    row.given_name,
    row.middle_names,
    row.email,
  ].some(nonEmpty);

  return nonEmpty(row.medicare_number) && nonEmpty(row.expiry_tokens) && hasNameClue;
}

export function medicareAfterpayEligibility(
  row: MedicareAfterpayCandidate | null | undefined,
  _today = new Date(),
): MedicareAfterpayEligibility {
  if (row?.afterpay_used) return 'used';
  if (!isRetainedMedicareCandidate(row)) return 'incomplete';
  return 'eligible';
}
