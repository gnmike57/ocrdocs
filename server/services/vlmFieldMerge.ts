/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Merges the fields the worker's Qwen page-merge returned (vlm_v2 pipeline) into the regex extraction of the same
 * text. Regex stays the validator: a Qwen value is only kept if it passes the same label/typed-shape sanity gate,
 * and a disagreement is surfaced as a 'warning' for human review instead of silently picking a side.
 *
 * Ownership: only values the model tagged as the applicant's fill the catalogue fields identities are grouped on. A
 * parent's "John" or a referee's phone number is stored as its own field ("Parent 1: Given Names"), never in the
 * applicant's slot, and a regex hit that turns out to be another person's value is downgraded to a warning.
 */
import { BANK_FIELD_DEFINITIONS, CORE_IDENTIFIER_DEFINITIONS } from '../../src/data/bankFields';
import { cleanNameValue, rejectReason } from '../../src/utils/valueSanity';
import type { ExtractionResult, FieldCategory } from '../../src/types';
import type { ExtractedField } from '../db/contracts';

export const SUBJECTS = ['applicant', 'spouse', 'parent', 'dependant', 'employer', 'referee', 'other'] as const;
export type Subject = (typeof SUBJECTS)[number] | 'unknown';

export interface VlmField {
  name: string;
  value: string;
  source: 'print' | 'handwriting';
  confidence: number;
  digitsVerified: boolean | null;
  evidence: string;
  /** Whose detail this is; 'unknown' when the worker did not say (never treated as the applicant silently). */
  subject: Subject;
  section: string;
  /** 1-based position within a multi-value cell ("John and Mary" -> 1, 2). */
  entry: number;
  /** Which source produced the value: the local Qwen merge, LlamaCloud, or both (they agreed). */
  origin?: 'qwen' | 'llamaparse' | 'both';
  /** When the two sources disagreed: the value the losing source read, and which source it was. */
  alternateValue?: string;
  alternateSource?: string;
  /** S5 agent verdict on this field, when the file was flagged and inspected. */
  agent?: 'confirmed' | 'corrected' | 'unresolved';
  agentReasoning?: string;
  originalValue?: string;
}

export interface ReviewInfo {
  flags: Array<{ code: string; detail: string; page: number | null; field: string | null }>;
  verdicts: Array<{
    page: number;
    field: string;
    verdict: string;
    value: string;
    reasoning: string;
    downgraded: boolean;
  }>;
  s2?: { cleared: boolean; reason: string; auditSampled: boolean };
}

/** Read an untrusted value as a plain object, or undefined when it is not one. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

/** Flags, agent verdicts and the S2 decision from the worker: untrusted, so rebuilt field by field and capped. */
export function parseReview(input: unknown): ReviewInfo | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const r = input as Record<string, unknown>;
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  const flags = (Array.isArray(r.flags) ? r.flags : []).slice(0, 100).flatMap((raw) => {
    const f = asRecord(raw);
    if (!f || typeof f.code !== 'string') return [];
    return [
      {
        code: f.code.slice(0, 40),
        detail: str(f.detail, 300),
        page: typeof f.page === 'number' && Number.isInteger(f.page) ? f.page : null,
        field: typeof f.field === 'string' ? f.field.slice(0, 64) : null,
      },
    ];
  });
  const verdicts = (Array.isArray(r.verdicts) ? r.verdicts : []).slice(0, 100).flatMap((raw) => {
    const v = asRecord(raw);
    if (!v || typeof v.field !== 'string') return [];
    const verdict = v.verdict;
    if (verdict !== 'confirmed' && verdict !== 'corrected' && verdict !== 'unresolved') return [];
    return [
      {
        page: typeof v.page === 'number' && Number.isInteger(v.page) ? v.page : 0,
        field: v.field.slice(0, 64),
        verdict,
        value: str(v.value, 500),
        reasoning: str(v.reasoning, 600),
        downgraded: v.downgraded === true,
      },
    ];
  });
  const s2raw = asRecord(r.s2);
  const s2 = s2raw
    ? { cleared: s2raw.cleared === true, reason: str(s2raw.reason, 300), auditSampled: s2raw.auditSampled === true }
    : undefined;
  if (!flags.length && !verdicts.length && !s2) return undefined;
  return { flags, verdicts, ...(s2 ? { s2 } : {}) };
}

/** Add the agent's verdict to a merged field: unresolved is always a warning; corrections and confirmations are noted. */
function annotate(f: ExtractedField, v: VlmField): ExtractedField {
  if (!v.agent) return f;
  const why = v.agentReasoning ? `: ${v.agentReasoning}` : '';
  if (v.agent === 'unresolved') {
    return {
      ...f,
      validated: false,
      validationStatus: 'warning',
      confidence: Math.min(f.confidence, 0.5),
      sourceSection: `${f.sourceSection ?? ''} Agent could not settle this${why}`.trim(),
    };
  }
  if (v.agent === 'corrected') {
    return {
      ...f,
      sourceSection:
        `${f.sourceSection ?? ''} Agent corrected "${v.originalValue ?? ''}" to "${f.value ?? ''}"${why}`.trim(),
    };
  }
  return { ...f, sourceSection: `${f.sourceSection ?? ''} Agent confirmed${why}`.trim() };
}

export const DOCUMENT_TYPES = [
  'loan_application',
  'bank_statement',
  'payslip',
  'drivers_licence',
  'passport',
  'medicare_card',
  'tax_return',
  'utility_bill',
  'employment_contract',
  'id_form_other',
  'other',
] as const;
export function parseDocumentType(input: unknown): string | undefined {
  return typeof input === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(input) ? input : undefined;
}

/** Qwen's field keys that differ from the app's field ids. */
const ALIAS: Record<string, string> = { drivers_licence_number: 'drivers_licence', occupation: 'occupation_industry' };

/** Short labels for other people's fields, e.g. "Parent 1: Given Names". */
const LABELS: Record<string, string> = {
  given_names: 'Given Names',
  family_name: 'Family Name',
  date_of_birth: 'Date of Birth',
  residential_address: 'Address',
  mobile_number: 'Mobile',
  email_address: 'Email',
  drivers_licence: 'Licence Number',
  passport_details: 'Passport',
  occupation_industry: 'Occupation',
  tax_file_number: 'Tax File Number',
  account_number: 'Account Number',
  bsb: 'BSB',
  abn: 'ABN',
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const UNCLEAR = " Owner not stated: check it is the applicant's.";

/** Fields Qwen can return that the regex catalogue has no definition for. Kept, unvalidated, for review. */
const EXTRA_FIELDS: Record<string, { name: string; category: FieldCategory }> = {
  account_number: { name: 'Account Number', category: 'facility' },
  tax_file_number: { name: 'Tax File Number', category: 'identity' },
};

const DEFS = new Map([...BANK_FIELD_DEFINITIONS, ...CORE_IDENTIFIER_DEFINITIONS].map((d) => [d.id, d]));
const MAX_FIELDS = 400;

/** The worker payload is untrusted input: keep only well-formed entries, capped in count and length. */
export function parseVlmFields(input: unknown): VlmField[] {
  if (!Array.isArray(input)) return [];
  const out: VlmField[] = [];
  for (const raw of input.slice(0, MAX_FIELDS)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.name !== 'string' || typeof r.value !== 'string' || !r.value.trim()) continue;
    const conf =
      typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0.5;
    out.push({
      name: r.name.slice(0, 64),
      value: r.value.trim().slice(0, 500),
      source: r.source === 'handwriting' ? 'handwriting' : 'print',
      confidence: conf,
      digitsVerified: typeof r.digits_verified === 'boolean' ? r.digits_verified : null,
      evidence: typeof r.evidence === 'string' ? r.evidence.slice(0, 200) : '',
      subject: (SUBJECTS as readonly string[]).includes(r.subject as string) ? (r.subject as Subject) : 'unknown',
      section: typeof r.section === 'string' ? r.section.slice(0, 120) : '',
      entry: typeof r.entry === 'number' && Number.isInteger(r.entry) && r.entry >= 1 ? Math.min(r.entry, 20) : 1,
      ...(r.origin === 'qwen' || r.origin === 'llamaparse' || r.origin === 'both' ? { origin: r.origin } : {}),
      ...(typeof r.alternateValue === 'string' ? { alternateValue: r.alternateValue.slice(0, 500) } : {}),
      ...(typeof r.alternateSource === 'string' ? { alternateSource: r.alternateSource.slice(0, 32) } : {}),
      ...(r.agent === 'confirmed' || r.agent === 'corrected' || r.agent === 'unresolved' ? { agent: r.agent } : {}),
      ...(typeof r.agentReasoning === 'string' ? { agentReasoning: r.agentReasoning.slice(0, 600) } : {}),
      ...(typeof r.originalValue === 'string' ? { originalValue: r.originalValue.slice(0, 500) } : {}),
    });
  }
  return out;
}

const same = (a: string | null, b: string) =>
  (a ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') === b.toLowerCase().replace(/[^a-z0-9]/g, '');

export function mergeVlmFields(
  regex: ExtractionResult[],
  vlm: VlmField[],
  toField: (r: ExtractionResult) => ExtractedField,
): ExtractedField[] {
  const fields = regex.map(toField);
  const byId = new Map(regex.map((r, i) => [r.fieldId, i]));
  // Highest-confidence reading of each field first, so a later weaker duplicate never overwrites it.
  const ordered = [...vlm].sort((a, b) => b.confidence - a.confidence);
  const done = new Set<string>();
  const others: Array<{ id: string; value: string; subject: Subject; section: string }> = [];

  for (const v of ordered) {
    const id = ALIAS[v.name] ?? v.name;
    const who = v.origin === 'llamaparse' ? 'LlamaParse' : v.origin === 'both' ? 'Qwen and LlamaParse agree' : 'Qwen';
    const other = v.alternateValue
      ? ` The ${v.alternateSource ?? 'other source'} read "${v.alternateValue}" instead.`
      : '';
    const note = `${who} (${v.source})${v.section ? `, under "${v.section}"` : ''}${v.evidence ? `: ${v.evidence}` : ''}${other}`;

    // Another person's detail: its own named field, never the applicant's slot.
    if (v.subject !== 'applicant' && v.subject !== 'unknown') {
      const def = DEFS.get(id);
      const cleaned = cleanNameValue(id, v.value);
      if (def && rejectReason(id, cleaned, def.exampleLabels ?? [])) continue;
      const label = `${cap(v.subject)} ${v.entry}: ${LABELS[id] ?? def?.name ?? id}`;
      if (done.has(label)) continue;
      done.add(label);
      others.push({ id, value: cleaned, subject: v.subject, section: v.section });
      fields.push(
        annotate(
          {
            name: label,
            value: cleaned,
            confidence: v.confidence,
            sourceSection: note,
            validated: false,
            validationStatus: v.digitsVerified === false ? 'warning' : 'pending',
            correctedValue: null,
            approved: false,
            category: def?.category ?? 'identity',
          },
          v,
        ),
      );
      continue;
    }
    if (done.has(id)) continue;
    const unclear = v.subject === 'unknown' ? UNCLEAR : '';

    // Only ids the regex catalogue does not define become extras; account_number, for one, IS a catalogue field.
    const extra = DEFS.has(id) ? undefined : EXTRA_FIELDS[id];
    if (extra) {
      done.add(id);
      fields.push(
        annotate(
          {
            name: extra.name,
            value: v.value,
            confidence: v.confidence,
            sourceSection: note + unclear,
            validated: false,
            validationStatus: v.digitsVerified === false || unclear ? 'warning' : 'pending',
            correctedValue: null,
            approved: false,
            category: extra.category,
          },
          v,
        ),
      );
      continue;
    }

    const def = DEFS.get(id);
    const idx = byId.get(id);
    if (!def || idx === undefined) continue;
    const value = cleanNameValue(id, v.value);
    if (rejectReason(id, value, def.exampleLabels ?? [])) continue; // form text or wrong shape: not a value
    done.add(id);

    const cur = fields[idx];
    if (cur.value === null || cur.value === '') {
      fields[idx] = {
        ...cur,
        value,
        confidence: v.confidence,
        sourceSection: note + unclear,
        validated: false,
        validationStatus: v.digitsVerified === false || unclear ? 'warning' : 'pending',
      };
    } else if (same(cur.value, value)) {
      // two independent readers agree; an unstated owner still needs a look
      fields[idx] = {
        ...cur,
        confidence: Math.max(cur.confidence, v.confidence),
        ...(unclear
          ? { validationStatus: 'warning' as const, sourceSection: (cur.sourceSection ?? '') + unclear }
          : {}),
      };
    } else if (v.digitsVerified !== false) {
      fields[idx] = {
        ...cur,
        value,
        confidence: Math.min(v.confidence, 0.6),
        validated: false,
        validationStatus: 'warning',
        sourceSection: `${note}. Regex read "${cur.value}" instead; check the page.${unclear}`,
      };
    }
    // else: Qwen's digits were not read by any OCR engine, so the regex reading stands.
    fields[idx] = annotate(fields[idx], v);
  }

  // A regex hit that is really somebody else's value (the parent's "John" read into given_names) is not trusted.
  for (const o of others) {
    const idx = byId.get(o.id);
    if (idx === undefined) continue;
    const cur = fields[idx];
    if (cur.value === null || !same(cur.value, o.value)) continue;
    const applicantHasIt = vlm.some(
      (v) =>
        (v.subject === 'applicant' || v.subject === 'unknown') &&
        (ALIAS[v.name] ?? v.name) === o.id &&
        same(v.value, o.value),
    );
    if (applicantHasIt) continue;
    fields[idx] = {
      ...cur,
      confidence: Math.min(cur.confidence, 0.5),
      validated: false,
      validationStatus: 'warning',
      sourceSection:
        `${cur.sourceSection ?? ''} This value also appears under "${o.section || o.subject}" (${o.subject}); check it is the applicant's.`.trim(),
    };
  }
  return fields;
}
