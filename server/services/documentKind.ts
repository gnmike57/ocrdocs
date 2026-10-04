/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic document-kind classification, so every document lands in the
 * right section of a profile (licence, passport, bank statement, ...).
 *
 * The vlm_v2 pipeline can emit a `documentType`, but it is off in production,
 * so on the live corpus every document had no kind at all. This classifier
 * scores the filename, the extracted field names and the raw OCR text against
 * each kind in DOCUMENT_TYPES, and a model-supplied type still wins when present.
 */

import { DOCUMENT_TYPES, parseDocumentType } from './vlmFieldMerge';

export type DocumentKind = (typeof DOCUMENT_TYPES)[number];

interface Rule {
  kind: DocumentKind;
  filename: RegExp;
  /** Distinct phrases; each one found in the OCR text is separate evidence. */
  phrases: RegExp[];
  /** Display names of fields whose presence slightly supports this kind. */
  fields: string[];
  /** Headings of documents that mention this kind without being one (measured misfires). */
  exclude?: RegExp;
}

// Phrases are specific on purpose: regex-extracted fields are noisy (a tax
// estimate carries a "Medicare levy", a credit guide an "Australian credit
// licence"), so fields alone can never decide a kind.
const RULES: Rule[] = [
  {
    kind: 'passport',
    filename: /passport|护照/i,
    phrases: [
      /\bpassport\s+(no|number)\b/i,
      /P<[A-Z]{3}/,
      /bearer of this passport/i,
      /date of (issue|expiry)/i,
      /\bpassport\b/i,
    ],
    fields: ['Passport / Travel Document'],
    exclude:
      /company name|consular legali[sz]ation|application form|application for assessment|vaccination|covid|sars-cov|crime check|right to work|change of contact/i,
  },
  {
    kind: 'drivers_licence',
    filename: /licen[cs]e|\bdl\b|driver/i,
    phrases: [
      /driver'?s?\s+licen[cs]e/i,
      /licen[cs]e\s*(no|number)\b/i,
      /licen[cs]e\s+expiry/i,
      /licen[cs]e\s+class|\bclass\s+[CR]\b/i,
    ],
    fields: ['Driver’s Licence Details', 'Driver Licence Expiry Date'],
    exclude: /credit (report|rating|score)|equifax|illion|experian|cover letter|chartered accountant|certify this is/i,
  },
  {
    kind: 'medicare_card',
    filename: /medicare/i,
    phrases: [/medicare\s+(card|number|no)\b/i, /\bmedicare\b(?!\s+levy)/i],
    fields: ['Medicare Number'],
    exclude: /centrelink|parental leave|family tax benefit/i,
  },
  {
    kind: 'bank_statement',
    filename: /statement|stmt|transaction/i,
    phrases: [
      /opening balance/i,
      /closing balance/i,
      /statement (period|opening|closing)/i,
      /transaction (details|history|listing)/i,
      /account statement/i,
    ],
    fields: ['Bank State Branch (BSB)', 'Australian Bank Account Number'],
    exclude: /\bASIC\b|company statement|extract of particulars/i,
  },
  {
    kind: 'payslip',
    filename: /pay\s*slip|payslip|pay\s*advice/i,
    phrases: [/gross pay/i, /net pay/i, /pay period/i, /\bytd\b|year to date/i, /superannuation guarantee/i],
    fields: [],
  },
  {
    kind: 'tax_return',
    filename: /\btax\b|\bato\b|assessment|\bitr\b/i,
    phrases: [/notice of assessment/i, /taxable income/i, /tax return/i, /taxation (estimate|office)/i, /income tax/i],
    fields: [],
  },
  {
    kind: 'utility_bill',
    filename: /bill|electric|energy|water|\bgas\b|telstra|optus|\bagl\b/i,
    phrases: [/amount due/i, /supply charge/i, /usage charges?/i, /electricity|gas usage/i, /\bkwh\b/i],
    fields: [],
  },
  {
    kind: 'employment_contract',
    filename: /contract|offer\s*letter|employment/i,
    phrases: [/employment (contract|agreement)/i, /letter of offer/i, /terms of employment/i, /commencement date/i],
    fields: [],
  },
  {
    kind: 'loan_application',
    filename: /application|fact\s*find|loan/i,
    phrases: [
      /loan application/i,
      /applicant\s*(1|one|details)/i,
      /fact find/i,
      /serviceability/i,
      /credit (guide|assistance)/i,
    ],
    fields: [],
  },
];

/**
 * Classify one document. A filename match or each distinct phrase scores 2, a
 * phrase in the opening 400 characters (the document's heading) 1 more, and
 * each supporting field 0.5. The winner needs at least 4 points -- two
 * independent pieces of evidence -- otherwise the document is `other`.
 */
export function classifyDocument(input: {
  filename: string;
  fieldNames?: Iterable<string>;
  rawText?: string | null;
  modelType?: unknown;
}): DocumentKind {
  const fromModel = parseDocumentType(input.modelType) as DocumentKind | undefined;
  if (fromModel && fromModel !== 'other') return fromModel;

  const fieldSet = new Set(input.fieldNames ?? []);
  // Bounded: OCR text is untrusted and can be megabytes.
  const text = (input.rawText ?? '').slice(0, 20_000);
  const heading = text.slice(0, 400);
  let best: DocumentKind = 'other';
  let bestScore = 3.5;
  for (const rule of RULES) {
    if (rule.exclude && (rule.exclude.test(input.filename) || rule.exclude.test(heading))) continue;
    let score = rule.filename.test(input.filename) ? 2 : 0;
    for (const phrase of rule.phrases) {
      if (!phrase.test(text)) continue;
      score += 2;
      if (phrase.test(heading)) score += 1;
    }
    for (const field of rule.fields) if (fieldSet.has(field)) score += 0.5;
    if (score > bestScore) {
      best = rule.kind;
      bestScore = score;
    }
  }
  return best;
}

/** Kinds the identity-search ID-type filters care about (filename-only hints). */
export type FilenameKindHint = 'passport' | 'drivers_licence' | 'medicare_card' | 'financial';

/**
 * Which ID-relevant kinds a FILENAME alone hints at. The identity list cannot
 * afford a full per-document classifyDocument (raw text + every field), so the
 * filter evidence reuses the same filename regexes the full classifier uses --
 * one source of truth, and the same excludes apply (a credit report whose
 * filename says "driver licence" must not hint at a licence).
 */
export function filenameKindHints(filename: string): Set<FilenameKindHint> {
  const out = new Set<FilenameKindHint>();
  for (const rule of RULES) {
    if (!rule.filename.test(filename)) continue;
    if (rule.exclude && rule.exclude.test(filename)) continue;
    if (rule.kind === 'passport' || rule.kind === 'drivers_licence' || rule.kind === 'medicare_card') {
      out.add(rule.kind);
    } else if (rule.kind !== 'employment_contract') {
      // Statements, payslips, tax, bills and loan documents are the
      // "Financials/Credit" bucket for the identity search.
      out.add('financial');
    }
  }
  return out;
}
