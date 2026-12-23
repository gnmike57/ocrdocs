/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare patient-name sanitisation.
 *
 * The archive PHI extraction (`medicare_index.json`) concatenated form labels
 * into `full_name` for many rows, e.g. "Title Mr First Name Joel",
 * "Mother Parent DOB", "Pauline PATIENT Winstanley", "Mr Ross PATIENT Howard".
 * Its upstream `name_status = 'ok'` is therefore not trustworthy: 570 rows were
 * marked ok, but only ~135 actually contain a usable full name.
 *
 * This module strips template/label artifacts and honorifics from the raw full
 * name, normalises ALL-CAPS tokens to title case, and accepts a patient name
 * only when at least two real name tokens remain (a full name). Rows whose
 * cleaned name has zero or one token do NOT count as having a usable full name:
 * they stay non-'ok', can be retained as partial profiles (raw extraction
 * preserved for reference/search), and are excluded from completeness and
 * Afterpay eligibility.
 */

export type MedicareNameStatus = 'ok' | 'incomplete' | 'missing' | 'suspect' | 'form_label';
export type MedicareNameReason =
  | 'empty'
  | 'too_few_tokens'
  | 'all_initials'
  | 'too_long'
  | 'invalid_character'
  | 'prose_fragment'
  | null;

export interface CleanedMedicareName {
  valid: boolean;
  /** Cleaned display name (honorific + name tokens, title-cased where all caps). */
  displayName: string;
  /** Canonical honorific (Mr/Mrs/Ms/Miss/Master/Dr) or ''. */
  title: string;
  /** Kept name tokens after artifact/honorific removal (display-cased). */
  tokens: string[];
  givenName: string;
  middleNames: string;
  surname: string;
  status: MedicareNameStatus;
  reason: MedicareNameReason;
}

const HONORIFICS: Record<string, string> = {
  mr: 'Mr',
  mrs: 'Mrs',
  ms: 'Ms',
  miss: 'Miss',
  master: 'Master',
  dr: 'Dr',
};

/** Form labels, relationship words and template tokens never part of a real name. */
const ARTIFACT_TOKENS = new Set([
  'title', 'first', 'last', 'name', 'names', 'surname', 'given', 'middle',
  'mother', 'father', 'parent', 'parents', 'dob', 'date', 'birth',
  'patient', 'patients', 'address', 'copy', 'ws', 'details', 'card',
  'medicare', 'medicarecard', 'number', 'numbers', 'of', 'the', 'and', 'a',
  'son', 'daughter', 'child', 'partner', 'spouse', 'dependant', 'dependent',
  'holder', 'cardholder', 'sex', 'male', 'female', 'gender', 'expiry',
  'valid', 'to', 'from', 'signature', 'reference', 'ref', 'no', 'num', 'id',
  'phone', 'email', 'suburb', 'state', 'postcode', 'postal', 'code',
  'consent', 'claim', 'benefit', 'health', 'fund', 'safety', 'net',
  // Document headings / address fragments seen in the archive.
  'summary', 'printed', 'unit', 'fresh', 'po', 'box', 'level', 'floor', 'flat', 'suite',
  // Credentials and clinical/service vocabulary from practitioner headers.
  'fracp', 'frcp', 'mbbs', 'bsc', 'msc', 'phd', 'dnp', 'racgp', 'facd', 'neurology',
  'cardiology', 'oncology', 'radiology', 'surgery', 'medicine', 'physician', 'surgeon',
  'consultant', 'registrar', 'specialist', 'clinic', 'medical', 'hospital', 'practice',
  'dentist', 'dental', 'pharmacy', 'physio', 'therapist', 'services',
]);

const NAME_TOKEN_RE = /^[A-Za-z][A-Za-z'’\-]*$/;

function titleCaseIfAllCaps(token: string): string {
  if (token.length <= 1) return token;
  if (token !== token.toUpperCase() || !/[A-Z]/.test(token)) return token;
  // Capitalise each letter-run split on apostrophes/hyphens: O'BRIEN -> O'Brien, MARY-JANE -> Mary-Jane.
  return token
    .split(/(['’\-])/)
    .map((part) => {
      if (!part || /^['’\-]$/.test(part)) return part;
      if (part.length === 1) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join('');
}

function statusForInvalid(tokens: string[], upstream?: string | null): MedicareNameStatus {
  const up = (upstream || '').trim().toLowerCase();
  if (up === 'suspect' || up === 'form_label' || up === 'missing') return up;
  if (tokens.length === 0) return 'missing';
  if (tokens.length === 1) return 'incomplete';
  return 'suspect';
}

export function cleanMedicareName(
  rawFullName: string | null | undefined,
  rawTitle?: string | null,
  upstreamStatus?: string | null,
): CleanedMedicareName {
  const source = String(rawFullName ?? '').trim();
  if (!source) {
    return {
      valid: false,
      displayName: '',
      title: '',
      tokens: [],
      givenName: '',
      middleNames: '',
      surname: '',
      status: statusForInvalid([], upstreamStatus),
      reason: 'empty',
    };
  }
  const words = source.split(/\s+/).filter(Boolean);
  let title = '';
  let hadInvalidChar = false;
  const kept: string[] = [];
  for (const word of words) {
    if (!NAME_TOKEN_RE.test(word)) {
      hadInvalidChar = true;
      continue;
    }
    const lower = word.toLowerCase();
    if (HONORIFICS[lower]) {
      if (!title) title = HONORIFICS[lower];
      continue;
    }
    if (ARTIFACT_TOKENS.has(lower)) continue;
    kept.push(word);
  }
  // Fall back to a real stored honorific only when the full_name had none.
  if (!title && rawTitle) {
    const stored = HONORIFICS[String(rawTitle).trim().toLowerCase()];
    if (stored) title = stored;
  }
  const displayTokens = kept.map(titleCaseIfAllCaps);
  const fail = (reason: MedicareNameReason): CleanedMedicareName => ({
    valid: false,
    displayName: '',
    title: hadInvalidChar ? '' : title,
    tokens: displayTokens,
    givenName: '',
    middleNames: '',
    surname: '',
    status: statusForInvalid(displayTokens, upstreamStatus),
    reason,
  });
  if (hadInvalidChar) return fail('invalid_character');
  if (displayTokens.length < 2) return fail('too_few_tokens');
  if (!displayTokens.some((t) => t.length >= 2)) return fail('all_initials');
  if (displayTokens.some((t) => t.length > 30)) return fail('too_long');
  // Real name tokens begin with a capital; all-lowercase rows are prose fragments from
  // the source documents ("status if changes occurred following", "be contacted to arrange").
  if (displayTokens.some((t) => !/^[A-Z]/.test(t))) return fail('prose_fragment');
  const displayName = [title, ...displayTokens].filter(Boolean).join(' ');
  return {
    valid: true,
    displayName,
    title,
    tokens: displayTokens,
    givenName: displayTokens[0] ?? '',
    middleNames: displayTokens.slice(1, -1).join(' '),
    surname: displayTokens[displayTokens.length - 1] ?? '',
    status: 'ok',
    reason: null,
  };
}
