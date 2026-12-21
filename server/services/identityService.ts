/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Groups documents into identities by their extracted given_names +
 * family_name + date_of_birth, without a dedicated `identities` table: the
 * grouping key is derived at read time from whatever the latest extraction
 * for each document actually says, so it can never drift from the real
 * fields data. A document missing family_name or date_of_birth on its latest
 * extraction has nothing reliable to group by and is reported separately as
 * unassigned rather than guessed into a bucket.
 */

import { createHash } from 'crypto';
import type { DocumentRepo } from '../db/repositories/documentRepo';
import type { ExtractionRepo } from '../db/repositories/extractionRepo';
import type { DocumentRow, FieldRow } from '../db/contracts';
import type { HeadshotService, IdentityPhoto } from './headshotService';
import { BANK_FIELD_DEFINITIONS, CORE_IDENTIFIER_DEFINITIONS } from '../../src/data/bankFields';
import { canonicalDob, isPlausibleIdentityDob, isReliableDob } from './dobKey';
import { addressKey, consolidateBuckets, licenceKeysOf, looseDobKey, nameTokens } from './identityConsolidation';
import type { RearLicenceEvidence } from './rearLicenceService';
import { parseFullDate, parseMonthYear } from './rearLicenceEvidence';
import type { IdentifierBboxService, NormalizedBBox } from './identifierBboxService';
import { classifyDocument, filenameKindHints, type DocumentKind } from './documentKind';
import {
  canonicaliseIdentifier,
  isValidIdentifier,
  tierExplanation,
  verificationTier,
  type IdentifierKind,
} from './identifierKey';

/**
 * The `fields` table stores each row's human-readable display name (e.g.
 * "Given Names / First Name"), not its short id ("given_names") -- that's
 * what `field_name` actually holds (see toExtractedField() in server.ts).
 * Resolve ids to the real display name from the shared catalogue rather than
 * hardcoding the string, so this can never silently drift from bankFields.ts.
 */
function displayNameFor(fieldId: string): string {
  const def = [...BANK_FIELD_DEFINITIONS, ...CORE_IDENTIFIER_DEFINITIONS].find((f) => f.id === fieldId);
  if (!def) {
    throw new Error(`Unknown field id "${fieldId}" -- not present in the field catalogue`);
  }
  return def.name;
}

const GIVEN_NAMES_FIELD = displayNameFor('given_names');
const FAMILY_NAME_FIELD = displayNameFor('family_name');
const DATE_OF_BIRTH_FIELD = displayNameFor('date_of_birth');
const LICENCE_NUMBER_FIELD = displayNameFor('drivers_licence');
const LICENCE_EXPIRY_FIELD = displayNameFor('licence_expiry');
const ADDRESS_FIELD = displayNameFor('residential_address');
// ID-type filter evidence (the identity search chips): what each document
// carries beyond the grouping fields above. Resolved from the catalogue like
// the grouping fields, so a rename in bankFields.ts cannot silently break it.
const MEDICARE_FIELD = displayNameFor('medicare_number');
const RESIDENCY_FIELD = displayNameFor('residency_status');
const COUNTRY_OF_BIRTH_FIELD = displayNameFor('country_of_birth');
const BSB_FIELD = displayNameFor('bsb');
const BANK_ACCOUNT_FIELD = displayNameFor('account_number');
// Identifier display names, resolved from the catalogue like the grouping
// fields above, so a rename in bankFields.ts cannot silently break this.
const PASSPORT_FIELD = displayNameFor('passport_details');
const LICENCE_FIELD = displayNameFor('drivers_licence');
const LICENCE_CARD_FIELD = displayNameFor('licence_card_number');
const CARD_NUMBER_FIELD = displayNameFor('card_number_masked');
const RESIDENTIAL_ADDRESS_FIELD = displayNameFor('residential_address');
const POSTAL_ADDRESS_FIELD = displayNameFor('postal_address');
const UNIT_FIELD = displayNameFor('unit_level');
const STREET_NUMBER_FIELD = displayNameFor('street_number');
const STREET_NAME_FIELD = displayNameFor('street_name_type');
const SUBURB_FIELD = displayNameFor('suburb_locality');
const STATE_FIELD = displayNameFor('state_territory');
const POSTCODE_FIELD = displayNameFor('postcode');
const OCCUPATION_FIELD = displayNameFor('occupation_industry');
const EMPLOYER_FIELD = displayNameFor('employer_details');
const EMPLOYMENT_STATUS_FIELD = displayNameFor('employment_status');
const CREDIT_SCORE_FIELD = displayNameFor('credit_score');

/**
 * The field catalogue's logical order (title â†’ given â†’ middle â†’ family â†’ dob â†’
 * â€¦ â†’ structural identifiers 104+), keyed by the display name that `fields`
 * rows actually store. `fieldBreakdown` is sorted by this so every identity's
 * lines read in the catalogue's order instead of alphabetically.
 */
const FIELD_ORDER = new Map<string, number>();
for (const def of [...BANK_FIELD_DEFINITIONS, ...CORE_IDENTIFIER_DEFINITIONS]) {
  FIELD_ORDER.set(def.name, def.number);
}

/** Unknown names sort after every catalogue field, alphabetically among themselves. */
function byCatalogueOrder(a: { name: string }, b: { name: string }): number {
  const an = FIELD_ORDER.get(a.name) ?? Number.MAX_SAFE_INTEGER;
  const bn = FIELD_ORDER.get(b.name) ?? Number.MAX_SAFE_INTEGER;
  return an - bn || a.name.localeCompare(b.name);
}

export interface IdentityFieldEntry {
  name: string;
  value: string;
  confidence: number;
  approved: boolean;
  documentId: string;
  documentFilename: string;
}

export interface DocumentPreview {
  id: string;
  filename: string;
  mimeType: string | null;
  status: string;
}

export interface IdentitySummary {
  identityId: string;
  givenNames: string;
  familyName: string;
  fullName: string;
  dob: string;
  documentCount: number;
  extractedCount: number;
  pendingCount: number;
  failedCount: number;
  /** URL of the first verified head photo for this person, or null when none exists yet. */
  thumbnailUrl: string | null;
  /** Number of extracted head photos attached to this identity. */
  photoCount: number;
  previewDocuments: DocumentPreview[];
  /**
   * Exact-key identity ids folded into this profile by consolidation (always
   * includes identityId). Any of them resolves to this profile.
   */
  mergedIdentityIds: string[];
  /**
   * What has been READ for this one person: a format-valid driver's licence
   * number attributed to exactly this identity, and the licence card number
   * read off the card itself â€” an assigned rear occurrence whose document
   * OCR carries the card's number.
   */
  licencesRead: { licence: boolean; card: boolean };
  /**
   * ID-type evidence behind the identity-search filters (IdentitiesView chips).
   * Computed from this profile's documents: filename kind hints, the fields the
   * snapshot carries, and where the rear-licence cards were placed.
   */
  idEvidence: IdentityIdEvidence;
  /**
   * Lowercase haystack of every detail this profile features (names, DOB,
   * filenames, every extracted field value, identifier keys). The identity
   * search matches any token of the query against it.
   */
  searchText: string;
}

/** The licence requirement is BOTH sides: (front scan or number) AND (back scan or card number). */
export interface IdentityIdEvidence {
  /** A licence front scan or a licence number read for this person. */
  licenceFrontOrNumber: boolean;
  /** A licence back scan (a placed rear card) or the card number read off it. */
  licenceBackOrCard: boolean;
  /** Passport evidence positively identified as Australian. */
  passportAus: boolean;
  /**
   * Passport evidence that is overseas, or whose origin cannot be confirmed as
   * Australian (a bare passport number with no nationality signal). The corpus
   * is Australian credit applications, where a submitted passport overwhelmingly
   * belongs to an overseas-born applicant, so an unmarked passport reads overseas.
   */
  passportIntl: boolean;
  /** A Medicare card scan or a Medicare number read. */
  medicare: boolean;
  /** Financial or credit documents: statements, payslips, tax, bills, loans, BSB/account/credit score. */
  financials: boolean;
}

/** A rear-licence row as currently placed; `assignmentBasis` says why. */
export type PlacedRearLicence = RearLicenceEvidence & {
  assignmentBasis: RearPlacement['basis'];
  /** The DOB printed on the rear card (day-first key or ''), for month/year sorting. */
  rearDob: string;
  /** Evidence field NAMES the placement used (never values), e.g. ['expiryMonthYear','familyName']. */
  assignmentEvidence: string[];
  /** For a demoted name-only match: candidate profile ids a reviewer can confirm. */
  assignmentHints: string[];
  /** Why a row was not placed (aggregate-safe code), e.g. 'name_only_uncorroborated'. */
  assignmentReason: string | null;
};

/**
 * Overlay live placements on the sidecar rows. A row the sidecar called
 * assigned but that no longer resolves to a profile is reported as unassigned
 * rather than pointing at an identity that does not exist.
 */
function applyPlacements(rears: RearLicenceEvidence[], placements: Map<string, RearPlacement>): PlacedRearLicence[] {
  return rears.map((rear) => {
    const placed = placements.get(rear.occurrenceKey);
    const rearDob = placed?.rearDob ?? '';
    const evidence = placed?.evidence ?? [];
    const hints = placed?.hints ?? [];
    if (placed?.identityId) {
      return {
        ...rear,
        identityId: placed.identityId,
        assignmentState: 'assigned' as const,
        assignmentBasis: placed.basis,
        rearDob,
        assignmentEvidence: evidence,
        assignmentHints: hints,
        assignmentReason: null,
      };
    }
    // A demoted, uncorroborated name-only match is not silently dropped: it
    // goes to the review queue with the candidate profile ids, never placed.
    const demoted = placed?.basis === 'name_only' && hints.length > 0;
    return {
      ...rear,
      identityId: null,
      assignmentState: (demoted
        ? 'needs_review'
        : rear.assignmentState === 'assigned'
          ? 'unassigned'
          : rear.assignmentState) as RearLicenceEvidence['assignmentState'],
      assignmentBasis: demoted ? ('name_only' as const) : null,
      rearDob,
      assignmentEvidence: evidence,
      assignmentHints: hints,
      assignmentReason: placed?.reason ?? null,
    };
  });
}

/** Where a rear-licence row belongs right now, and why. */
export interface RearPlacement {
  identityId: string | null;
  basis:
    | 'document'
    | 'stored_identity'
    | 'licence_number'
    | 'licence_and_name'
    | 'dob_and_name'
    | 'dob_and_address'
    | 'name_and_address'
    | 'expiry_date'
    | 'expiry_and_name'
    | 'expiry_month_year'
    | 'expiry_month_year_and_name'
    | 'dob_only'
    | 'dob_month_year'
    | 'name_only'
    | null;
  /**
   * The DOB printed on the rear card's own document (day-first key,
   * `yyyymmdd`, or '' when the rear OCR carries none). The evidence queue
   * sorts unplaced rears by its month and year so a reviewer sees all the
   * cards of one birth month together.
   */
  rearDob: string;
  /** Evidence field names (never values) used to place this row. */
  evidence: string[];
  /** For demoted name-only matches: candidate profile ids a reviewer can confirm. */
  hints: string[];
  /** Why a row was not placed: an aggregate-safe code, e.g. 'name_only_uncorroborated'. */
  reason: string | null;
}

export interface UnassignedDocument {
  id: string;
  filename: string;
  mimeType: string | null;
  status: string;
  uploadedAt: string;
  /** Head photos found in this document (e.g. a passport scan with no name+DOB yet). */
  photos: IdentityPhoto[];
}

export interface IdentityDocumentDetail {
  document: DocumentRow;
  extraction: ReturnType<ExtractionRepo['getFullResult']> | null;
  /** Which section of the profile this document belongs in (see documentKind.ts). */
  documentKind: DocumentKind;
}

/**
 * A key identifier (passport / driver's licence) for one person, with the evidence a
 * reviewer needs to trust it: the verification tier, how many independent source
 * documents produced the same value, and those exact files.
 */
export interface KeyIdentifier {
  kind: IdentifierKind;
  /** Display label, e.g. "Passport Number". */
  label: string;
  /** The best value found, as extracted (may carry a country prefix or spaces). */
  value: string;
  /** `value` reduced to letters+digits, which is what the format check compares. */
  canonical: string;
  tier: 'triple_checked' | 'single_source' | 'format_fail';
  /** What the tier means, ready to show. */
  explanation: string;
  /** How many distinct source documents produced this same canonical value. */
  sourceCount: number;
  /** The exact source files, so the value can be traced back and eyeballed. */
  sources: Array<{
    documentId: string;
    filename: string;
    mimeType: string;
    /** Automatic (server-persisted) normalized region of the identifier on the page image. */
    bbox?: NormalizedBBox;
    /** Which generator produced `bbox` (e.g. 'auto-tesseract'), when present. */
    bboxSource?: string;
    /** Optional direct preview URL (e.g. a rear-licence card crop instead of a page). */
    previewUrl?: string;
    previewLabel?: string;
  }>;
}

/** The credit score, which the owner treats as one of the three real headings. */
export interface CreditScoreSummary {
  value: string;
  /** Source file the score was read from. */
  documentId: string;
  filename: string;
}

/** The person's current residential address, promoted to Tier 1 on the profile page. */
export interface IdentityAddressSummary {
  value: string;
  sourceField?: string;
  documentId?: string;
  documentFilename?: string;
}

/** The work sub-heading: current job title + company, deciphered when needed. */
export interface IdentityEmploymentSummary {
  jobTitle: string;
  company: string;
  employmentStatus: string;
  documentId?: string;
  documentFilename?: string;
  decipheredFromText?: boolean;
}

export interface IdentityDetail extends IdentitySummary {
  documents: IdentityDocumentDetail[];
  fieldBreakdown: IdentityFieldEntry[];
  /** Every head photo extracted across this person's documents (verified first). */
  photos: IdentityPhoto[];
  /**
   * Passport, driver's-licence, licence-card and other identifier values with
   * their verification tier, corroboration count and exact source files.
   */
  keyIdentifiers: KeyIdentifier[];
  /** The credit score, if any document for this person carried one. */
  creditScore: CreditScoreSummary | null;
  /** Current residential address promoted to Tier 1 (null when none was extracted). */
  currentAddress?: IdentityAddressSummary | null;
  /** Work sub-heading: current job title and company (attempted from fields then raw text). */
  employment?: IdentityEmploymentSummary | null;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Compares DOBs by their canonical key, so `24/11/1963` and `24 NOV 1963` are
 * the same person. Ambiguous numeric dates (both leading parts <= 12) keep their
 * raw digits rather than guessing an ordering, so distinct values never merge.
 * See ./dobKey.ts for the measured failure this replaces.
 */
function normalizeDob(value: string): string {
  return canonicalDob(value);
}

function titleCase(value: string): string {
  return value.toLowerCase().replace(/\b\p{L}/gu, (ch) => ch.toUpperCase());
}

function identityIdFor(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

interface IdentityGroup {
  givenNames: string;
  familyName: string;
  dob: string;
  /** Exact-key ids merged into this group (the group's own id first). */
  memberIds: string[];
  documents: DocumentRow[];
  /**
   * Aggregated ID-type evidence over this profile's FINAL documents (after
   * identifier-based attachment), for the identity-search filters.
   */
  idFacts: IdentityIdFacts;
  /**
   * Lowercase haystack of every detail this profile's documents feature:
   * names, DOB, filenames, every extracted field value, plus the canonical
   * licence/passport keys. The identity search matches against this so a
   * reviewer can find a person by any detail, not just the name.
   */
  searchText: string;
}

/**
 * Raw per-profile facts the ID-type filter composition reads. Kept separate
 * from the flags so the region rules (a nationality word list) stay testable
 * against the exact values the documents carry.
 */
interface IdentityIdFacts {
  /** A document is a licence scan (filename) or carries a licence number. */
  hasLicenceDoc: boolean;
  /** A licence-named scan whose filename says rear/back — a BACK side scan. */
  hasLicenceBackDoc: boolean;
  /** A document is a passport scan (filename) or carries a passport value. */
  hasPassportDoc: boolean;
  /** Raw passport cell values; may carry an issuing-country prefix (CHN, AUS). */
  passportValues: string[];
  /** Residency/citizenship and country-of-birth values across the profile. */
  originValues: string[];
  hasMedicareDoc: boolean;
  hasFinancialDoc: boolean;
}

/** A passport cell that starts with a 3-letter issuing-country code ("CHN EH9692611"). */
const PASSPORT_COUNTRY_PREFIX_RE = /^([A-Z]{3})\s/;

/**
 * Region a passport value claims via its own country prefix. `AUS` is the
 * Australian passport; any other issuing country (CHN, NZL, GBR, ...) is
 * overseas. Values without a prefix say nothing here.
 */
function passportRegionFromValue(value: string): 'aus' | 'intl' | null {
  const match = PASSPORT_COUNTRY_PREFIX_RE.exec((value || '').trim().toUpperCase());
  if (!match) return null;
  return match[1] === 'AUS' ? 'aus' : 'intl';
}

/**
 * Values that say the person is an AUSTRALIAN CITIZEN, which is what an
 * Australian passport holder is. Measured against the real corpus values
 * ("AUSTRALIAN", "Australian citizen", "Aust. Citizen", "AUSTRALIA",
 * "Citizen"). Bare "resident"/PR wording is deliberately NOT a citizen
 * signal: a permanent resident keeps their overseas passport.
 */
const AU_CITIZEN_RE =
  /australian citizen|aust\.?\s*citizen|^australian$|^australia$|^citizen$|australian by (birth|descent)/i;

/** Country names/origins seen in the corpus's citizenship and country-of-birth values. */
const OVERSEAS_ORIGIN_RE =
  /\b(china|chinese|peoples? republic|new zealand|nz|malaysia|malaysian|korea|korean|vietnam|vietnamese|philippines?|filipino|india|indian|hong ?kong|taiwan|taiwanese|japan|japanese|singapore|indonesia|thailand|nepal(?:ese)?|sri ?lanka|pakistan(?:i)?|bangladesh(?:i)?|fiji(?:an)?|samoa(?:n)?|tonga(?:n)?|england|scotland|wales|ireland|britain|british|united kingdom|germany|german|france|french|italy|italian|spain|spanish|greece|greek|portugal|portuguese|poland|polish|russia|ukraine|netherlands|dutch|holland|belgium|sweden|norway|denmark|finland|switzerland|hungary|romania|czech|turkey|turkish|lebanon(?:ese)?|iraq(?:i)?|iran|israel|saudi|egypt(?:ian)?|nigeria|ghana|kenya(?:n)?|south africa|zimbabwe|ethiopia|somali|sudan|colombia|venezuela|ecuador|peru(?:vian)?|bolivia|brazil|argentin|chile|uruguay|mexico|guatemala|cambodia|laos|myanmar|burma|mongolia|uzbekistan|kazakhstan|afghan(?:istan)?)\b/i;

/**
 * Residency wording that says the person is a NON-citizen resident (a
 * permanent/temporary visa holder), whose passport is therefore an overseas
 * one: "Permanent resident", "permanent visa", "PR 155", "visa holder".
 */
const RESIDENT_NOT_CITIZEN_RE = /\bpermanent resident\b|\bpermanent visa\b|\bvisa holder\b|\bpr\s*\d{2,3}\b/i;

function looksAustralianCitizenship(value: string): boolean {
  return AU_CITIZEN_RE.test(value.trim());
}

function looksOverseasOrigin(value: string): boolean {
  const v = value.trim();
  return OVERSEAS_ORIGIN_RE.test(v) || RESIDENT_NOT_CITIZEN_RE.test(v);
}

/** A fresh no-evidence fact set, used as the pre-aggregation placeholder. */
function emptyIdFacts(): IdentityIdFacts {
  return {
    hasLicenceDoc: false,
    hasLicenceBackDoc: false,
    hasPassportDoc: false,
    passportValues: [],
    originValues: [],
    hasMedicareDoc: false,
    hasFinancialDoc: false,
  };
}

/** A licence-named file whose filename says rear/back is a BACK side scan. */
const LICENCE_BACK_FILENAME_RE = /\brear\b|\bback\b/i;

/** Hard cap so one pathological field value cannot blow up the list payload. */
const SEARCH_TEXT_MAX_CHARS = 4000;

/**
 * One lowercase haystack per profile covering EVERY detail the profile
 * features: names, DOB, document filenames, every extracted field value
 * (corrected value wins, like the breakdown shows), plus the canonical
 * licence keys and passport number so zero-padded/bare variants both match.
 */
function identitySearchText(
  group: { givenNames: string; familyName: string; dob: string; documents: DocumentRow[] },
  fieldRowsByDoc: Map<string, FieldRow[]>,
  linkFields: Map<string, { licence: string }>,
): string {
  const parts = new Set<string>();
  for (const piece of [group.givenNames, group.familyName, group.dob]) {
    if (piece && piece.trim()) parts.add(piece.trim());
  }
  for (const doc of group.documents) {
    if (doc.filename) parts.add(doc.filename);
    for (const row of fieldRowsByDoc.get(doc.id) ?? []) {
      const value = (row.corrected_value ?? row.field_value ?? '').trim();
      if (value) parts.add(value);
    }
    // Identifier keys: `038608335` and `38608335` must both find the person,
    // whatever form the corpus happened to store.
    const licenceCell = linkFields.get(doc.id)?.licence ?? '';
    for (const key of licenceKeysOf(licenceCell)) parts.add(key);
    const passportCanonical = canonicaliseIdentifier(fieldValueOf(fieldRowsByDoc.get(doc.id) ?? [], PASSPORT_FIELD));
    if (passportCanonical) parts.add(passportCanonical);
  }
  let text = [...parts].join(' ').toLowerCase();
  if (text.length > SEARCH_TEXT_MAX_CHARS) text = text.slice(0, SEARCH_TEXT_MAX_CHARS);
  return text;
}

/** The effective value of one field row list (corrected value wins), like fieldValue over rows. */
function fieldValueOf(rows: FieldRow[], name: string): string {
  const row = rows.find((f) => f.field_name === name && (f.corrected_value ?? f.field_value));
  return row ? (row.corrected_value ?? row.field_value ?? '').trim() : '';
}

export function createIdentityService(
  documentRepo: DocumentRepo,
  extractionRepo: ExtractionRepo,
  headshotService: HeadshotService,
  bboxService?: IdentifierBboxService,
) {
  /**
   * `getExtractionsByDocument` is ORDER BY created_at DESC, so index 0 is the
   * latest extraction â€” this is the one grouping and the breakdown read from.
   */
  function latestExtraction(documentId: string) {
    const extractions = extractionRepo.getExtractionsByDocument(documentId);
    return extractions[0];
  }

  function fieldValue(fields: ReturnType<ExtractionRepo['getFields']>, name: string): string {
    const row = fields.find((f) => f.field_name === name && (f.corrected_value ?? f.field_value));
    const value = row ? (row.corrected_value ?? row.field_value ?? '') : '';
    return value.trim();
  }

  // Display names of the identifier fields now live at module scope with the
  // grouping fields above, so the module-level search-haystack builder and the
  // in-service identifier readers share one resolution.
  /**
   * Gather the passport and licence values across every document in a group and attach
   * the evidence.
   *
   * Corroboration is computed LIVE from the documents that actually produced the value,
   * rather than stored, so it can never drift out of date: if two documents carry
   * `EH9692611` the count is 2, and the reviewer sees both filenames. A value seen in a
   * single document is `single_source` (still qualifying under the owner's rule) and a
   * value that fails the Australian shape is reported as `format_fail` rather than being
   * hidden, so a masked or mis-OCR'd number stays visible for correction.
   */
  const IDENTIFIER_KIND_ORDER: IdentifierKind[] = ['passport', 'licence', 'licence_card', 'medicare', 'card'];

  function keyIdentifiersFor(documents: IdentityDocumentDetail[]): KeyIdentifier[] {
    const byKind: Record<
      IdentifierKind,
      {
        field: string;
        label: string;
        /** canonical -> { best value, docs that produced it } */
        seen: Map<string, { value: string; docs: Map<string, IdentityDocumentDetail> }>;
      }
    > = {
      passport: { field: PASSPORT_FIELD, label: 'Passport Number', seen: new Map() },
      licence: { field: LICENCE_FIELD, label: "Driver's Licence Number", seen: new Map() },
      licence_card: { field: LICENCE_CARD_FIELD, label: 'Licence Card Number', seen: new Map() },
      medicare: { field: MEDICARE_FIELD, label: 'Medicare Number', seen: new Map() },
      card: { field: CARD_NUMBER_FIELD, label: 'Card Number (Masked)', seen: new Map() },
    };

    for (const detail of documents) {
      if (!detail.extraction) continue;
      for (const kind of IDENTIFIER_KIND_ORDER) {
        const bucket = byKind[kind];
        for (const f of detail.extraction.fields) {
          if (f.name !== bucket.field) continue;
          const effective = (f.correctedValue ?? f.value ?? '').trim();
          if (!effective) continue;
          const canonical = canonicaliseIdentifier(effective);
          if (!canonical) continue;
          // Every Australian licence and passport format contains at least one
          // digit. A digit-less "reading" (form labels like `Driver's Licence
          // Details = Name Australian Credit License Number`, legal fragments)
          // is a parse artifact of the surrounding text, not an identifier: it
          // can never be a number, so it is not a reading at all. Reporting it
          // as `format_fail` would tell the reviewer to look for a number that
          // was never on the page.
          if (!/\d/.test(canonical)) continue;
          const existing = bucket.seen.get(canonical);
          if (existing) {
            existing.docs.set(detail.document.id, detail);
          } else {
            bucket.seen.set(canonical, {
              value: effective,
              docs: new Map([[detail.document.id, detail]]),
            });
          }
        }
      }
    }

    const out: KeyIdentifier[] = [];
    for (const kind of IDENTIFIER_KIND_ORDER) {
      const bucket = byKind[kind];
      if (bucket.seen.size === 0) continue;
      // Prefer the value with the most independent sources; tie-break on first seen so
      // the result is stable across requests.
      const ranked = Array.from(bucket.seen.entries()).sort(
        (a, b) => b[1].docs.size - a[1].docs.size || a[0].localeCompare(b[0]),
      );
      for (const [canonical, entry] of ranked) {
        const mimeFor = (d: IdentityDocumentDetail) => d.document.mime_type ?? '';
        const previewable = (d: IdentityDocumentDetail) => {
          const mime = mimeFor(d);
          return (
            mime.startsWith('image/') ||
            mime === 'application/pdf' ||
            mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          );
        };
        // Prefer a source document the UI can actually render, so the identifier
        // image pane is not left blank because a .docx happened to come first.
        const orderedDocs = Array.from(entry.docs.values()).sort(
          (a, b) => Number(previewable(b)) - Number(previewable(a)),
        );
        const sources = orderedDocs.map((d) => {
          const box = bboxService?.lookup(d.document.id, kind, canonical) ?? null;
          return {
            documentId: d.document.id,
            filename: d.document.filename,
            mimeType: mimeFor(d),
            ...(box
              ? { bbox: { x: box.x, y: box.y, w: box.w, h: box.h }, bboxSource: box.source }
              : {}),
          };
        });
        // An entry only exists here when a value was found, so a format failure is the
        // only non-qualifying outcome; narrow away the 'absent' tier the helper also models.
        const tier = verificationTier(kind, canonical, sources.length);
        const reportedTier = tier === 'absent' ? 'format_fail' : tier;
        out.push({
          kind,
          label: bucket.label,
          value: entry.value,
          canonical,
          tier: reportedTier,
          explanation: tierExplanation(reportedTier, sources.length),
          sourceCount: sources.length,
          sources,
        });
      }
    }
    // Passport, licence, Medicare, card; within a kind, strongest evidence first (already ranked).
    return out.sort(
      (a, b) => IDENTIFIER_KIND_ORDER.indexOf(a.kind) - IDENTIFIER_KIND_ORDER.indexOf(b.kind),
    );
  }

  /** The person's credit score, with the exact document it was read from. */
  function creditScoreFor(documents: IdentityDocumentDetail[]): CreditScoreSummary | null {
    for (const detail of documents) {
      if (!detail.extraction) continue;
      const row = detail.extraction.fields.find((f) => f.name === CREDIT_SCORE_FIELD);
      const effective = (row?.correctedValue ?? row?.value ?? '').trim();
      if (effective) {
        return { value: effective, documentId: detail.document.id, filename: detail.document.filename };
      }
    }
    return null;
  }

  function cleanProfileValue(raw: unknown): string {
    return String(raw ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[,;:\-–]+\s*/, '')
      .replace(/\s+[,;:\-–]+$/, '');
  }

  function isJunkProfileValue(value: string): boolean {
    if (!value || value.length < 2 || value.length > 180) return true;
    if (!/[A-Za-z]/.test(value)) return true;
    if (/^(?:n\/?a|nil|none|unknown|not\s+(?:stated|provided|available|applicable)|[-—/]+)$/i.test(value)) return true;
    if (/https?:\/\/|www\./i.test(value)) return true;
    if (/\b(?:field\s*name|given\s*names?|family\s*name|date\s*of\s*birth|residential\s*address|occupation|employer)\b.*\b(?:label|value)\b/i.test(value))
      return true;
    return false;
  }

  interface FieldCandidate {
    value: string;
    confidence: number;
    approved: boolean;
    documentId: string;
    documentFilename: string;
  }

  const ADDRESS_COMPONENT_FIELDS = new Set([
    UNIT_FIELD,
    STREET_NUMBER_FIELD,
    STREET_NAME_FIELD,
    SUBURB_FIELD,
    STATE_FIELD,
    POSTCODE_FIELD,
  ]);

  /** Every non-empty value of one field across all of a person's documents. */
  function fieldCandidatesAcrossDocuments(
    documents: IdentityDocumentDetail[],
    fieldName: string,
  ): FieldCandidate[] {
    const out: FieldCandidate[] = [];
    for (const detail of documents) {
      const extraction = detail.extraction;
      if (!extraction) continue;
      for (const f of extraction.fields) {
        if (f.name !== fieldName) continue;
        const value = cleanProfileValue(f.correctedValue ?? f.value ?? '');
        if (!value) continue;
        out.push({
          value,
          confidence: Number.isFinite(f.confidence) ? Number(f.confidence) : 0,
          approved: Boolean(f.approved),
          documentId: detail.document.id,
          documentFilename: detail.document.filename,
        });
      }
    }
    return out;
  }

  /** Approved first, then higher confidence; stable for equal candidates. */
  function byCandidatePreference(a: FieldCandidate, b: FieldCandidate): number {
    return Number(b.approved) - Number(a.approved) || b.confidence - a.confidence;
  }

  /** A value we are willing to promote as an address rather than showing junk. */
  function isPlausibleAddressValue(raw: string): boolean {
    const value = cleanProfileValue(raw);
    if (!value || value.length < 8 || value.length > 240) return false;
    if (isJunkProfileValue(value)) return false;
    if (/\b\d{1,2}:\d{2}\b/.test(value)) return false; // clock/timestamp headers
    if (/https?:\/\/|www\.|@/i.test(value)) return false;
    const words = value.match(/[A-Za-z]{2,}/g) ?? [];
    if (words.length < 2) return false;
    if (!/\d/.test(value)) return false;
    return true;
  }

  function normaliseStateCode(raw: string): string {
    const compact = raw.replace(/\s+/g, '').toUpperCase();
    if (/^(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT)$/.test(compact)) return compact;
    return raw;
  }

  function composeAddressParts(parts: {
    unit: string;
    streetNumber: string;
    streetName: string;
    suburb: string;
    state: string;
    postcode: string;
  }): string {
    const street = [parts.streetNumber, parts.streetName].filter(Boolean).join(' ');
    let value = [parts.unit ? `Unit ${parts.unit}` : '', street].filter(Boolean).join(' ');
    if (parts.suburb) value += `${value ? ', ' : ''}${parts.suburb}`;
    const tail = [parts.state, parts.postcode].filter(Boolean).join(' ');
    if (tail) value += `${value ? ' ' : ''}${tail}`;
    return cleanProfileValue(value);
  }

  /**
   * Tier 1 current address: the best plausible Residential Address across the
   * person's documents, otherwise an address composed from the structured
   * components of ONE document (never mixing fields from different pages).
   * Postal address is only a last-resort fallback when it reads as a street
   * address. Junk values like a bare postcode, timestamp or OCR fragment are
   * rejected instead of being promoted.
   */
  function currentAddressFor(documents: IdentityDocumentDetail[]): IdentityAddressSummary | null {
    const direct = fieldCandidatesAcrossDocuments(documents, RESIDENTIAL_ADDRESS_FIELD)
      .filter((c) => isPlausibleAddressValue(c.value))
      .sort(byCandidatePreference)[0];
    if (direct) {
      return {
        value: direct.value,
        sourceField: RESIDENTIAL_ADDRESS_FIELD,
        documentId: direct.documentId,
        documentFilename: direct.documentFilename,
      };
    }

    let bestComponent: { value: string; score: number; documentId: string; documentFilename: string } | null = null;
    for (const detail of documents) {
      const extraction = detail.extraction;
      if (!extraction) continue;
      const byName = new Map<string, { value: string; confidence: number; approved: boolean }>();
      for (const f of extraction.fields) {
        if (!ADDRESS_COMPONENT_FIELDS.has(f.name)) continue;
        const value = cleanProfileValue(f.correctedValue ?? f.value ?? '');
        if (!value) continue;
        if (
          f.name === STREET_NUMBER_FIELD ||
          f.name === UNIT_FIELD ||
          f.name === POSTCODE_FIELD
        ) {
          // Numeric components ("12", "3000") are meaningful even without letters.
          if (!/\d/.test(value) || value.length > 16) continue;
        } else if (isJunkProfileValue(value)) {
          continue;
        }
        const candidate = { value, confidence: Number(f.confidence) || 0, approved: Boolean(f.approved) };
        const existing = byName.get(f.name);
        if (
          !existing ||
          (candidate.approved && !existing.approved) ||
          (candidate.approved === existing.approved && candidate.confidence > existing.confidence)
        ) {
          byName.set(f.name, candidate);
        }
      }
      const streetName = byName.get(STREET_NAME_FIELD)?.value ?? '';
      if (!streetName) continue;
      const postcodeRaw = byName.get(POSTCODE_FIELD)?.value ?? '';
      const postcode = /^(?:0[2-9]\d{2}|[1-9]\d{3})$/.test(postcodeRaw.replace(/\s+/g, ''))
        ? postcodeRaw.replace(/\s+/g, '')
        : '';
      const parts = {
        unit: byName.get(UNIT_FIELD)?.value ?? '',
        streetNumber: byName.get(STREET_NUMBER_FIELD)?.value ?? '',
        streetName,
        suburb: byName.get(SUBURB_FIELD)?.value ?? '',
        state: normaliseStateCode(byName.get(STATE_FIELD)?.value ?? ''),
        postcode,
      };
      if (!parts.streetNumber && !parts.suburb && !parts.postcode) continue;
      const value = composeAddressParts(parts);
      if (!isPlausibleAddressValue(value)) continue;
      const present = [parts.unit, parts.streetNumber, parts.streetName, parts.suburb, parts.state, parts.postcode].filter(Boolean).length;
      const confidenceSum = [...byName.values()].reduce((sum, c) => sum + c.confidence, 0);
      const approvedBonus = [...byName.values()].some((c) => c.approved) ? 5 : 0;
      const score = present * 10 + approvedBonus + confidenceSum / Math.max(1, byName.size);
      if (!bestComponent || score > bestComponent.score) {
        bestComponent = {
          value,
          score,
          documentId: detail.document.id,
          documentFilename: detail.document.filename,
        };
      }
    }
    if (bestComponent) {
      return {
        value: bestComponent.value,
        sourceField: 'Address components',
        documentId: bestComponent.documentId,
        documentFilename: bestComponent.documentFilename,
      };
    }

    const postal = fieldCandidatesAcrossDocuments(documents, POSTAL_ADDRESS_FIELD)
      .filter((c) => isPlausibleAddressValue(c.value))
      .sort(byCandidatePreference)[0];
    if (postal) {
      return {
        value: postal.value,
        sourceField: POSTAL_ADDRESS_FIELD,
        documentId: postal.documentId,
        documentFilename: postal.documentFilename,
      };
    }
    return null;
  }

  const JOB_LABEL_RE =
    /\b(?:occupation(?:\s*\/\s*industry)?|job\s*title|profession|current\s+(?:job|role|position|occupation)|position\s+held|employment\s+role)\s*[:\-–]\s*([^\r\n]{2,100})/gi;
  const COMPANY_LABEL_RE =
    /\b(?:employer(?:\s*\/\s*company\s*name|\s*name)?|company\s*name|business\s*name)\s*[:\-–]\s*([^\r\n]{2,100})/gi;
  const EMPLOYER_PHRASE_RE =
    /\b(?:works?\s+(?:at|for)|employed\s+(?:by|at|with))\s+([^\r\n]{2,100})/gi;
  const EMPLOYMENT_FRAGMENT_RE =
    /\b(?:tribunal|agreement|complaint|verif|credit\s+provider|responsibility|for\s+more\s+details|payments\s+they\s+made|online\s+verification|homeaffairs|licen[cs]e\s*(?:no|number)|telephone|solicitor|conveyancer|abn|acn|tfn|bsb|www\.|@)\b/i;

  function cleanEmploymentValue(raw: string): string {
    let value = cleanProfileValue(raw);
    // Stop at the next inline label on the same line.
    value = value.split(/\s{2,}|\s+(?=(?:employer|company|occupation|job\s*title|abn|phone|email)\s*[:=-])/i)[0];
    // Drop a leading redundant label the OCR matcher kept ("Name: ...").
    value = cleanProfileValue(value.replace(/^(?:name|employer|company|business)\s*[:=-]\s*/i, ''));
    if (isJunkProfileValue(value)) return '';
    if (value.length > 90) return '';
    if (value.split(/\s+/).filter(Boolean).length > 8) return '';
    if (/^(?:full[- ]?time|part[- ]?time|casual|contractor|self[- ]?employed|unemployed)$/i.test(value)) return '';
    if (/^[\d\s.,-]+$/.test(value)) return '';
    if (EMPLOYMENT_FRAGMENT_RE.test(value)) return '';
    // A raw-text sentence ("operates as ...", "the company ...") is not a job/company.
    const words = value.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && words.filter((w) => /^[a-z]/.test(w)).length >= 2) return '';
    if (/[.!?;]\s+\S/.test(value)) return '';
    return value;
  }

  function cleanEmploymentStatus(raw: string): string {
    const value = cleanProfileValue(raw);
    if (isJunkProfileValue(value)) return '';
    if (value.length > 60) return '';
    if (EMPLOYMENT_FRAGMENT_RE.test(value)) return '';
    if (value.split(/\s+/).filter(Boolean).length > 8) return '';
    return value;
  }

  function decipherEmployment(rawText: string): { jobTitle: string; company: string } {
    let jobTitle = '';
    let company = '';
    if (!rawText) return { jobTitle, company };
    for (const m of rawText.matchAll(JOB_LABEL_RE)) {
      const candidate = cleanEmploymentValue(m[1] ?? '');
      if (candidate) {
        jobTitle = candidate;
        break;
      }
    }
    for (const rx of [COMPANY_LABEL_RE, EMPLOYER_PHRASE_RE]) {
      if (company) break;
      for (const m of rawText.matchAll(rx)) {
        const candidate = cleanEmploymentValue(m[1] ?? '');
        if (candidate) {
          company = candidate;
          break;
        }
      }
    }
    return { jobTitle, company };
  }

  function bestCleanedField(
    documents: IdentityDocumentDetail[],
    fieldName: string,
    cleaner: (raw: string) => string,
  ): { value: string; documentId?: string; documentFilename?: string } {
    const candidates = fieldCandidatesAcrossDocuments(documents, fieldName)
      .sort(byCandidatePreference)
      .map((c) => ({ ...c, cleaned: cleaner(c.value) }))
      .filter((c) => c.cleaned);
    const best = candidates[0];
    if (!best) return { value: '' };
    return {
      value: best.cleaned,
      documentId: best.documentId,
      documentFilename: best.documentFilename,
    };
  }

  /**
   * Tier 2 work sub-heading: current job title + company. Reads the best
   * plausible Occupation/Employer fields across all documents first; when
   * either is missing, tries strictly-labelled lines in document raw text.
   * Honest: returns null when no usable value exists rather than inventing one.
   */
  function employmentFor(documents: IdentityDocumentDetail[]): IdentityEmploymentSummary | null {
    const jobEntry = bestCleanedField(documents, OCCUPATION_FIELD, cleanEmploymentValue);
    const companyEntry = bestCleanedField(documents, EMPLOYER_FIELD, cleanEmploymentValue);
    const statusEntry = bestCleanedField(documents, EMPLOYMENT_STATUS_FIELD, cleanEmploymentStatus);
    let jobTitle = jobEntry.value;
    let company = companyEntry.value;
    let documentId = jobEntry.documentId ?? companyEntry.documentId ?? statusEntry.documentId;
    let documentFilename = jobEntry.documentFilename ?? companyEntry.documentFilename ?? statusEntry.documentFilename;
    let decipheredFromText = false;
    if (!jobTitle || !company) {
      for (const detail of documents) {
        const rawText = detail.extraction?.rawText ?? '';
        if (!rawText) continue;
        const found = decipherEmployment(rawText);
        if (!jobTitle && found.jobTitle) {
          jobTitle = found.jobTitle;
          documentId = documentId ?? detail.document.id;
          documentFilename = documentFilename ?? detail.document.filename;
          decipheredFromText = true;
        }
        if (!company && found.company) {
          company = found.company;
          documentId = documentId ?? detail.document.id;
          documentFilename = documentFilename ?? detail.document.filename;
          decipheredFromText = true;
        }
        if (jobTitle && company) break;
      }
    }
    // If the occupation value reads "Role at Company", split out the company
    // when no separate employer was extracted.
    if (jobTitle && !company) {
      const m = /^(.{2,70}?)\s+(?:at|@)\s+(.{2,80})$/i.exec(jobTitle);
      if (m) {
        const splitCompany = cleanEmploymentValue(m[2]);
        const splitTitle = cleanEmploymentValue(m[1]);
        if (splitCompany && splitTitle) {
          jobTitle = splitTitle;
          company = splitCompany;
        }
      }
    }
    if (!jobTitle && !company && !statusEntry.value) return null;
    return {
      jobTitle,
      company,
      employmentStatus: statusEntry.value,
      ...(documentId ? { documentId } : {}),
      ...(documentFilename ? { documentFilename } : {}),
      ...(decipheredFromText ? { decipheredFromText: true } : {}),
    };
  }

  /**
   * Merge licence-card numbers read off rear-card evidence into the promoted
   * key identifiers, so a card number detected on the back of the licence (the
   * top-right CARD NO. on VIC cards / equivalent) shows up as a Tier 1 value
   * with the rear crop as its source preview.
   */
  function mergeRearLicenceCardIdentifiers(
    keyIds: KeyIdentifier[],
    rears: PlacedRearLicence[],
  ): KeyIdentifier[] {
    const identifiers: KeyIdentifier[] = keyIds.map((k) => ({
      ...k,
      sources: (k.sources ?? []).map((s) => ({ ...s })),
    }));
    const licenceCanonicals = new Set(
      identifiers.filter((k) => k.kind === 'licence').map((k) => k.canonical),
    );
    for (const rear of rears) {
      const raw = String(rear.evidence?.cardNumber ?? '').trim();
      if (!raw) continue;
      const canonical = canonicaliseIdentifier(raw);
      if (!canonical || !/\d/.test(canonical)) continue;
      if (licenceCanonicals.has(canonical)) continue;
      const source = {
        documentId: rear.documentId ?? '',
        filename: rear.document || 'rear-licence',
        mimeType: 'image/jpeg',
        previewUrl: rear.cardUrl,
        previewLabel: 'Rear licence card crop',
      };
      let entry = identifiers.find((k) => k.kind === 'licence_card' && k.canonical === canonical);
      if (!entry) {
        const tier = verificationTier('licence_card', canonical, 1);
        const reported = tier === 'absent' ? 'format_fail' : tier;
        entry = {
          kind: 'licence_card',
          label: 'Licence Card Number',
          value: raw,
          canonical,
          tier: reported,
          explanation: tierExplanation(reported, 1),
          sourceCount: 1,
          sources: [source],
        };
        identifiers.push(entry);
      } else {
        const duplicate = entry.sources.some(
          (s) => (s.previewUrl && s.previewUrl === source.previewUrl) || (!s.previewUrl && source.documentId && s.documentId === source.documentId),
        );
        if (!duplicate) entry.sources.push(source);
        entry.sourceCount = entry.sources.length;
        const tier = verificationTier('licence_card', canonical, entry.sourceCount);
        entry.tier = tier === 'absent' ? 'format_fail' : tier;
        entry.explanation = tierExplanation(entry.tier, entry.sourceCount);
      }
    }
    for (const entry of identifiers) {
      if (entry.kind !== 'licence_card') continue;
      // Prefer the rear card crop as the first source preview.
      entry.sources.sort((a, b) => Number(Boolean(b.previewUrl)) - Number(Boolean(a.previewUrl)));
    }
    // A licence card number sometimes also lands in the masked payment-card
    // field; when both parse to the same canonical number, keep the specific
    // licence-card panel only (otherwise the same number shows twice).
    const licenceCardCanonicals = new Set(
      identifiers.filter((k) => k.kind === 'licence_card').map((k) => k.canonical),
    );
    const deduped = identifiers.filter(
      (k) => !(k.kind === 'card' && licenceCardCanonicals.has(k.canonical)),
    );
    return deduped.sort(
      (a, b) => IDENTIFIER_KIND_ORDER.indexOf(a.kind) - IDENTIFIER_KIND_ORDER.indexOf(b.kind),
    );
  }

  interface GroupSnapshot {
    groups: Map<string, IdentityGroup>;
    unassigned: UnassignedDocument[];
    /** Exact-key id or consolidated id -> consolidated id. */
    alias: Map<string, string>;
    /** Document id -> consolidated id, for documents that belong to a person. */
    documentIdentity: Map<string, string>;
    /** Latest linking fields for every document, grouped or not. */
    linkFields: Map<
      string,
      { family: string; given: string; dob: string; licence: string; passport: string; address: string; expiry: string }
    >;
    /** Documents attached to a profile by identifier evidence in this snapshot. */
    attachedDocumentIds: string[];
    /** Consolidated id -> the format-valid identifiers its documents carry. */
    clusterIdentifiers: Map<string, Set<string>>;
  }

  /**
   * The format-valid government identifiers a document carries on its latest
   * extraction. These are person-unique numbers, so they are the strongest
   * linking evidence this pipeline has â€” used both for consolidating buckets
   * (maiden/married surnames) and for attaching dob-less documents.
   */
  function documentIdentifiers(fields: ReturnType<ExtractionRepo['getFields']>): Set<string> {
    const out = new Set<string>();
    for (const key of licenceKeysOf(fieldValue(fields, LICENCE_NUMBER_FIELD))) out.add(key);
    const passportCanonical = canonicaliseIdentifier(fieldValue(fields, PASSPORT_FIELD));
    if (passportCanonical && isValidIdentifier('passport', passportCanonical)) out.add(passportCanonical);
    return out;
  }

  /**
   * Derived-group cache. buildGroups() scans every document plus its latest
   * extraction snapshot on every call (cheap per row, but the queue DB has
   * >14k documents, so rebuilding on each identity read made the app take
   * seconds per page). All readers share one cached build until the next
   * successful mutating request bumps the version -- see the invalidation
   * middleware in server.ts (uploads, worker results, field corrections and
   * approvals all land there). Invalidation is explicit rather than TTL-based
   * so a freshly corrected field is never masked by a stale snapshot.
   */
  let derivedGroupsVersion = 0;
  let cachedDerivedGroups: GroupSnapshot | null = null;
  let cachedDerivedGroupsVersion = -1;

  function builtGroups(): GroupSnapshot {
    if (cachedDerivedGroups && cachedDerivedGroupsVersion === derivedGroupsVersion) {
      return cachedDerivedGroups;
    }
    cachedDerivedGroups = buildGroups();
    cachedDerivedGroupsVersion = derivedGroupsVersion;
    return cachedDerivedGroups;
  }

  /** Called by the server on every successful mutating request (see server.ts). */
  function invalidateGroups() {
    derivedGroupsVersion += 1;
  }

  function buildGroups(): GroupSnapshot {
    const exact = new Map<string, IdentityGroup>();
    const unassigned: UnassignedDocument[] = [];
    const unassignedRows: DocumentRow[] = [];
    const linkFields: GroupSnapshot['linkFields'] = new Map();
    const documents = documentRepo.getAll();
    // One bounded, set-based read replaces the previous two SQLite queries per
    // document. The live queue database has >14k documents, so the old N+1
    // pattern made /api/identities take seconds and blocked every other API.
    const latest = extractionRepo.getLatestSnapshot([
      GIVEN_NAMES_FIELD,
      FAMILY_NAME_FIELD,
      DATE_OF_BIRTH_FIELD,
      LICENCE_NUMBER_FIELD,
      // The licence expiry is printed on the front AND the back; without it in
      // this set-based snapshot every expiry placement silently saw ''.
      LICENCE_EXPIRY_FIELD,
      ADDRESS_FIELD,
      PASSPORT_FIELD,
      // ID-type filter evidence: medicare / origin / financial fields. One
      // extra bounded read inside the same set-based snapshot query.
      MEDICARE_FIELD,
      RESIDENCY_FIELD,
      COUNTRY_OF_BIRTH_FIELD,
      BSB_FIELD,
      BANK_ACCOUNT_FIELD,
      CREDIT_SCORE_FIELD,
    ]);

    const park = (doc: DocumentRow, photos: ReturnType<HeadshotService['photosForDocument']>) => {
      unassigned.push({
        id: doc.id,
        filename: doc.filename,
        mimeType: doc.mime_type,
        status: doc.status,
        uploadedAt: doc.uploaded_at,
        photos,
      });
      unassignedRows.push(doc);
    };

    for (const doc of documents) {
      const snapshot = latest.get(doc.id);
      const photos = headshotService.photosForDocument(doc.id);
      if (!snapshot) {
        park(doc, photos);
        continue;
      }

      const fields = snapshot.fields;
      const givenNames = fieldValue(fields, GIVEN_NAMES_FIELD);
      const familyName = fieldValue(fields, FAMILY_NAME_FIELD);
      const dob = fieldValue(fields, DATE_OF_BIRTH_FIELD);
      // Keep the licence cell RAW (e.g. `38608335; D0736379`): reducing it here
      // would glue two card numbers into one key that can never match. The
      // consumers split it with licenceKeysOf().
      const licence = fieldValue(fields, LICENCE_NUMBER_FIELD);
      const licenceKeys = licenceKeysOf(licence);
      const passportCanonical = canonicaliseIdentifier(fieldValue(fields, PASSPORT_FIELD));
      const passport =
        passportCanonical &&
        isValidIdentifier('passport', passportCanonical) &&
        !licenceKeys.includes(passportCanonical)
          ? passportCanonical
          : '';
      // The licence expiry is printed on BOTH sides of the card, so a rear
      // scan's expiry can be matched against the fronts of the same holder.
      // Canonical YYYYMMDD for ANY calendar-valid date (an expiry is not a DOB
      // shape), falling back to the loose DOB key.
      const licenceExpiry = fieldValue(fields, LICENCE_EXPIRY_FIELD);
      const licenceExpiryCanonical = parseFullDate(licenceExpiry) || (isReliableDob(licenceExpiry) ? looseDobKey(licenceExpiry) : '');
      linkFields.set(doc.id, {
        family: nameTokens(familyName).join(''),
        given: nameTokens(givenNames).join(''),
        dob: isReliableDob(dob) ? looseDobKey(dob) : '',
        licence,
        passport,
        address: addressKey(fieldValue(fields, ADDRESS_FIELD)),
        expiry: licenceExpiryCanonical,
      });

      if (!familyName || !dob || !isReliableDob(dob) || !isPlausibleIdentityDob(dob)) {
        park(doc, photos);
        continue;
      }

      const key = `${normalizeText(familyName)}|${normalizeText(givenNames)}|${normalizeDob(dob)}`;
      const identityId = identityIdFor(key);
      const existing = exact.get(identityId);
      if (existing) {
        existing.documents.push(doc);
      } else {
        // idFacts/searchText are placeholders until the post-attachment
        // aggregation runs; both are replaced for every final group before
        // the snapshot is returned.
        exact.set(identityId, {
          givenNames,
          familyName,
          dob,
          memberIds: [identityId],
          documents: [doc],
          idFacts: emptyIdFacts(),
          searchText: '',
        });
      }
    }

    // Fold spelling variants of the same person into one profile. The profile
    // keeps the id, name and DOB of its largest exact bucket.
    const bucketIdentifiers = new Map<string, Set<string>>();
    for (const [id, group] of exact) {
      const ids = new Set<string>();
      for (const doc of group.documents) {
        const lf = linkFields.get(doc.id);
        if (!lf) continue;
        for (const key of licenceKeysOf(lf.licence)) ids.add(key);
        if (lf.passport) ids.add(lf.passport);
      }
      if (ids.size > 0) bucketIdentifiers.set(id, ids);
    }
    const clusterOf = consolidateBuckets(
      [...exact.entries()].map(([id, g]) => ({
        id,
        givenNames: g.givenNames,
        familyName: g.familyName,
        dob: g.dob,
        size: g.documents.length,
        identifiers: bucketIdentifiers.get(id),
      })),
    );

    const groups = new Map<string, IdentityGroup>();
    const alias = new Map<string, string>();
    for (const [id, group] of exact) {
      const root = clusterOf.get(id) ?? id;
      alias.set(id, root);
      if (!groups.has(root)) {
        const head = exact.get(root)!;
        groups.set(root, { ...head, memberIds: [root], documents: [...head.documents] });
      }
      if (id !== root) {
        const target = groups.get(root)!;
        target.memberIds.push(id);
        target.documents.push(...group.documents);
      }
    }
    const documentIdentity = new Map<string, string>();
    for (const [id, group] of groups) {
      for (const doc of group.documents) documentIdentity.set(doc.id, id);
    }

    // Identifier-based attachment of dob-less documents. A document whose
    // latest extraction has a reliable family+given name but no plausible DOB
    // still carries its own government identifiers; when exactly ONE profile
    // shares one of those numbers AND the names share a token, the document
    // belongs to that person. A contaminated joint-application page (two
    // people's numbers) matches more than one profile and stays unassigned
    // for a human, as does anything with no unique identifier evidence.
    const clusterIdentifiers = new Map<string, Set<string>>();
    for (const [id, ids] of bucketIdentifiers) {
      const root = clusterOf.get(id) ?? id;
      const target = clusterIdentifiers.get(root) ?? new Set<string>();
      for (const identifier of ids) target.add(identifier);
      clusterIdentifiers.set(root, target);
    }
    const attachedDocumentIds: string[] = [];
    const stillUnassigned: UnassignedDocument[] = [];
    for (let i = 0; i < unassignedRows.length; i += 1) {
      const row = unassignedRows[i];
      const snapshot = latest.get(row.id);
      const fields = snapshot?.fields;
      const givenTokens = fields ? nameTokens(fieldValue(fields, GIVEN_NAMES_FIELD)) : [];
      const familyTokens = fields ? nameTokens(fieldValue(fields, FAMILY_NAME_FIELD)) : [];
      const docIdentifiers = fields ? documentIdentifiers(fields) : new Set<string>();
      if (givenTokens.length === 0 || familyTokens.length === 0 || docIdentifiers.size === 0) {
        stillUnassigned.push(unassigned[i]);
        continue;
      }
      const candidates = new Set<string>();
      for (const [root, ids] of clusterIdentifiers) {
        let shared = false;
        for (const identifier of docIdentifiers) {
          if (ids.has(identifier)) {
            shared = true;
            break;
          }
        }
        if (!shared) continue;
        for (const memberId of groups.get(root)?.memberIds ?? []) {
          const bucket = exact.get(memberId);
          if (!bucket) continue;
          const tokens = new Set([...nameTokens(bucket.givenNames), ...nameTokens(bucket.familyName)]);
          if (givenTokens.some((t) => tokens.has(t)) || familyTokens.some((t) => tokens.has(t))) {
            candidates.add(root);
            break;
          }
        }
      }
      if (candidates.size === 1) {
        const root = [...candidates][0];
        groups.get(root)!.documents.push(row);
        documentIdentity.set(row.id, root);
        attachedDocumentIds.push(row.id);
      } else {
        stillUnassigned.push(unassigned[i]);
      }
    }

    // ID-type evidence and the search haystack over each profile's FINAL
    // documents (identifier-based attachment above may have added dob-less
    // scans), so the identity-search filters see exactly what the profile
    // actually holds. One set-based read of every grouped document's full
    // field rows feeds the haystack.
    const groupedDocIds: string[] = [];
    for (const group of groups.values()) {
      for (const doc of group.documents) groupedDocIds.push(doc.id);
    }
    const fieldRowsByDoc = extractionRepo.getAllFieldRowsForDocumentIds(groupedDocIds);
    for (const group of groups.values()) {
      group.idFacts = idFactsFor(group.documents, linkFields, latest);
      group.searchText = identitySearchText(group, fieldRowsByDoc, linkFields);
    }

    return {
      groups,
      unassigned: stillUnassigned,
      alias,
      documentIdentity,
      linkFields,
      attachedDocumentIds,
      clusterIdentifiers,
    };
  }

  /**
   * Aggregate the ID-type facts of one profile from its documents: filename
   * kind hints (one source of truth in documentKind.ts) plus the snapshot's
   * medicare/origin/financial fields, and the raw passport cells for the
   * region rules.
   */
  function idFactsFor(
    documents: DocumentRow[],
    linkFields: GroupSnapshot['linkFields'],
    latest: ReturnType<ExtractionRepo['getLatestSnapshot']>,
  ): IdentityIdFacts {
    const facts: IdentityIdFacts = {
      hasLicenceDoc: false,
      hasLicenceBackDoc: false,
      hasPassportDoc: false,
      passportValues: [],
      originValues: [],
      hasMedicareDoc: false,
      hasFinancialDoc: false,
    };
    for (const doc of documents) {
      const hints = filenameKindHints(doc.filename);
      const fields = latest.get(doc.id)?.fields ?? [];
      const licence = linkFields.get(doc.id)?.licence ?? fieldValue(fields, LICENCE_NUMBER_FIELD);
      const passportValue = fieldValue(fields, PASSPORT_FIELD);
      const medicare = fieldValue(fields, MEDICARE_FIELD);
      const residency = fieldValue(fields, RESIDENCY_FIELD);
      const countryOfBirth = fieldValue(fields, COUNTRY_OF_BIRTH_FIELD);
      const bsb = fieldValue(fields, BSB_FIELD);
      const account = fieldValue(fields, BANK_ACCOUNT_FIELD);
      const creditScore = fieldValue(fields, CREDIT_SCORE_FIELD);
      if (hints.has('drivers_licence') || licence.trim() !== '') facts.hasLicenceDoc = true;
      if (hints.has('drivers_licence') && LICENCE_BACK_FILENAME_RE.test(doc.filename)) facts.hasLicenceBackDoc = true;
      if (hints.has('passport') || passportValue.trim() !== '') {
        facts.hasPassportDoc = true;
        if (passportValue.trim() !== '') facts.passportValues.push(passportValue);
      }
      for (const origin of [residency, countryOfBirth]) {
        if (origin.trim() !== '') facts.originValues.push(origin);
      }
      if (hints.has('medicare_card') || medicare.trim() !== '') facts.hasMedicareDoc = true;
      if (hints.has('financial') || bsb.trim() !== '' || account.trim() !== '' || creditScore.trim() !== '') {
        facts.hasFinancialDoc = true;
      }
    }
    return facts;
  }

  /** Verified photos for every exact bucket folded into a profile, de-duplicated. */
  function photosForGroup(group: IdentityGroup): IdentityPhoto[] {
    const seen = new Set<string>();
    const photos: IdentityPhoto[] = [];
    for (const memberId of group.memberIds) {
      for (const photo of headshotService.photosForIdentity(memberId)) {
        if (seen.has(photo.url)) continue;
        seen.add(photo.url);
        photos.push(photo);
      }
    }
    return photos;
  }

  /**
   * Place every rear-licence row on a current profile, live, so regrouping or a
   * stale sidecar id can never strand a card on a profile that no longer exists.
   *
   * In order: the profile its own document belongs to; the profile its stored
   * identity id now resolves to; otherwise a UNIQUE match on the rear scan's
   * own OCR -- licence number (leading-zero-insensitively, across multi-value
   * cells), DOB corroborated by family name or street address, or family name
   * corroborated by street address. Anything ambiguous stays unassigned for a
   * human.
   */
  function placeRears(snapshot: GroupSnapshot, rears: RearLicenceEvidence[]): Map<string, RearPlacement> {
    // The same card was read as `038608335` on one page and `38608335` on
    // another, so licence keys compare with leading zeros collapsed.
    const normLicence = (key: string) => key.replace(/^0+/, '') || '0';
    const byLicence = new Map<string, Set<string>>();
    const byDob = new Map<string, Array<{ id: string; family: string; address: string }>>();
    const byFamilyAddress = new Map<string, Array<{ id: string; family: string }>>();
    const byExpiry = new Map<string, Set<string>>();
    // Expiry month/year (`YYYYMM`, e.g. 1999-03) — the big `MM-YY` mark on a
    // licence back is matched here against the fronts' licence expiry.
    const byExpiryMonthYear = new Map<string, Set<string>>();
    const byDobMonthYear = new Map<string, Set<string>>();
    for (const [docId, fields] of snapshot.linkFields) {
      const id = snapshot.documentIdentity.get(docId);
      if (!id) continue;
      for (const key of licenceKeysOf(fields.licence)) {
        const norm = normLicence(key);
        const set = byLicence.get(norm) ?? new Set<string>();
        set.add(id);
        byLicence.set(norm, set);
      }
      if (fields.dob) {
        const list = byDob.get(fields.dob) ?? [];
        list.push({ id, family: fields.family, address: fields.address });
        byDob.set(fields.dob, list);
        // Birth month/year is the fallback key the owner asked for: a date
        // digit on the rear card may be misread, the month and year cannot be
        // confused with another person's unless they truly share it.
        const dobMonthYear = fields.dob.slice(0, 6);
        const my = byDobMonthYear.get(dobMonthYear) ?? new Set<string>();
        my.add(id);
        byDobMonthYear.set(dobMonthYear, my);
      }
      if (fields.family && fields.address) {
        const list = byFamilyAddress.get(fields.address) ?? [];
        list.push({ id, family: fields.family });
        byFamilyAddress.set(fields.address, list);
      }
      // The licence expiry is printed on BOTH sides of the card, so a rear
      // scan's expiry can be matched against the fronts of grouped documents.
      if (fields.expiry) {
        const set = byExpiry.get(fields.expiry) ?? new Set<string>();
        set.add(id);
        byExpiry.set(fields.expiry, set);
        const expiryMonthYear = fields.expiry.slice(0, 6);
        if (/^\d{6}$/.test(expiryMonthYear)) {
          const my = byExpiryMonthYear.get(expiryMonthYear) ?? new Set<string>();
          my.add(id);
          byExpiryMonthYear.set(expiryMonthYear, my);
        }
      }
    }
    const unique = (ids: Iterable<string>) => {
      const set = new Set(ids);
      return set.size === 1 ? [...set][0] : null;
    };
    // The profile's head names, as a token set, for name corroboration.
    const nameTokensOf = (root: string) => {
      const profile = snapshot.groups.get(root);
      if (!profile) return new Set<string>();
      return new Set([...nameTokens(profile.givenNames), ...nameTokens(profile.familyName)]);
    };
    // Surname-only fragment piles match every family token; prefer named
    // matches when they reduce to one profile.
    const namedReduction = (candidates: Iterable<string>, tokens: Set<string>): string[] => {
      const matching = new Set<string>();
      for (const candidate of candidates) {
        const profileTokens = nameTokensOf(candidate);
        if (profileTokens.size === 0) continue;
        if ([...tokens].some((t) => profileTokens.has(t))) matching.add(candidate);
      }
      const named = [...matching].filter((root) => nameTokens(snapshot.groups.get(root)!.givenNames).length > 0);
      return named.length > 0 ? named : [...matching];
    };

    /** Does any token of the rear's family name appear on the given profile? */
    const nameCompatibleWith = (family: string, root: string): boolean => {
      const tokens = nameTokens(family);
      if (tokens.length === 0) return true;
      return [...tokens].some((t) => nameTokensOf(root).has(t));
    };

    const placements = new Map<string, RearPlacement>();
    for (const rear of rears) {
      const ev = rear.evidence;
      const make = (
        identityId: string | null,
        basis: RearPlacement['basis'],
        evidenceFields: string[] = [],
        extra: Partial<RearPlacement> = {},
      ): RearPlacement => ({ identityId, basis, rearDob: '', evidence: evidenceFields, hints: [], reason: null, ...extra });

      const fromDoc = rear.documentId ? snapshot.documentIdentity.get(rear.documentId) : undefined;
      const fromStored = rear.identityId ? snapshot.alias.get(rear.identityId) : undefined;
      const own = rear.documentId ? snapshot.linkFields.get(rear.documentId) : undefined;
      const rearDob = ev?.dob || own?.dob || '';
      if (fromDoc) {
        placements.set(rear.occurrenceKey, make(fromDoc, 'document', [], { rearDob }));
        continue;
      }
      if (fromStored) {
        placements.set(rear.occurrenceKey, make(fromStored, 'stored_identity', [], { rearDob }));
        continue;
      }
      if (!own && !ev) {
        placements.set(rear.occurrenceKey, make(null, null, [], { rearDob, reason: 'no_evidence' }));
        continue;
      }
      // Signals read off the rear card itself win; the whole-page OCR of the
      // page the rear sat on is the fallback for sidecar rows without evidence.
      const rearLicence = ev?.licenceNumber || own?.licence || '';
      const rearFamily = ev?.familyName || own?.family || '';
      const rearGiven = ev?.givenName || own?.given || '';
      const rearDobKey = ev?.dob ? looseDobKey(ev.dob) : (own?.dob ?? '');
      const rearFullExpiry = ev?.expiryFull || own?.expiry || '';
      const rearMonthYear =
        ev?.expiryMonth !== undefined && ev?.expiryYear !== undefined
          ? `${ev.expiryYear}${String(ev.expiryMonth).padStart(2, '0')}`
          : (() => {
              const my = parseMonthYear(own?.expiry);
              return my ? `${my.year}${String(my.month).padStart(2, '0')}` : '';
            })();
      const step = (identityId: string, basis: RearPlacement['basis'], evidenceFields: string[], extra?: Partial<RearPlacement>) => {
        placements.set(rear.occurrenceKey, make(identityId, basis, evidenceFields, { rearDob, ...extra }));
      };

      // Strong evidence (licence number / full expiry / DOB / address) applies
      // on verified rows, and on needs_review rows only through the rungs that
      // below stay unambiguous.
      const licenceCandidates = new Set<string>();
      for (const key of licenceKeysOf(rearLicence)) {
        for (const id of byLicence.get(normLicence(key)) ?? []) licenceCandidates.add(id);
      }
      const byNumber = licenceCandidates.size === 1 ? [...licenceCandidates][0] : null;
      let byNumberAndName: string | null = null;
      if (licenceCandidates.size > 1 && rearFamily) {
        const finalists = namedReduction(licenceCandidates, new Set(nameTokens(rearFamily)));
        if (finalists.length === 1) byNumberAndName = finalists[0];
      }
      if (byNumber) {
        step(byNumber, 'licence_number', ['licenceNumber']);
        continue;
      }
      if (byNumberAndName) {
        step(byNumberAndName, 'licence_and_name', ['licenceNumber', 'familyName']);
        continue;
      }

      const sameDob = rearDobKey ? (byDob.get(rearDobKey) ?? []) : [];
      const byName = rearFamily ? unique(sameDob.filter((c) => c.family === rearFamily).map((c) => c.id)) : null;
      const byAddress =
        own?.address && rearDobKey ? unique(sameDob.filter((c) => c.address === own.address).map((c) => c.id)) : null;
      const byFamilyAddressMatch =
        rearFamily && own?.address
          ? unique((byFamilyAddress.get(own.address) ?? []).filter((c) => c.family === rearFamily).map((c) => c.id))
          : null;
      if (byName) {
        step(byName, 'dob_and_name', ['dob', 'familyName']);
        continue;
      }
      if (byAddress) {
        step(byAddress, 'dob_and_address', ['dob', 'address']);
        continue;
      }
      if (byFamilyAddressMatch) {
        step(byFamilyAddressMatch, 'name_and_address', ['familyName', 'address']);
        continue;
      }

      // Expiry: printed on the front AND the back of the licence, so the rear
      // scan's expiry can be matched against the fronts of grouped documents.
      // Full date first (any calendar-valid date — expiry is not a DOB shape).
      const expiryFullKey = rearFullExpiry ? parseFullDate(rearFullExpiry) : '';
      let expiryCandidates: string[] = [];
      if (expiryFullKey) expiryCandidates = [...(byExpiry.get(expiryFullKey) ?? [])];
      else if (rearFullExpiry) expiryCandidates = [...(byExpiry.get(rearFullExpiry) ?? [])];
      // A needs_review row may only use expiry when that expiry is unique.
      if (expiryCandidates.length === 1) {
        const expiryField = ev?.expiryFull ? 'expiryFull' : 'expiryDate';
        const only = expiryCandidates[0];
        if (!rearFamily || nameCompatibleWith(rearFamily, only)) {
          step(only, 'expiry_date', [expiryField]);
          continue;
        }
      }
      if (expiryCandidates.length > 1 && rearFamily) {
        const finalists = namedReduction(expiryCandidates, new Set(nameTokens(rearFamily)));
        if (finalists.length === 1) {
          step(finalists[0], 'expiry_and_name', [ev?.expiryFull ? 'expiryFull' : 'expiryDate', 'familyName']);
          continue;
        }
      }

      // The big month/year mark printed on a Victorian licence back (e.g.
      // `03-99` → 1999-03). Unique across the corpus, with the rear's family
      // name (when read) not contradicting the candidate.
      if (rearMonthYear) {
        const monthCandidates = [...(byExpiryMonthYear.get(rearMonthYear) ?? [])];
        let finalists = monthCandidates;
        let usedName = false;
        if (rearFamily) {
          const named = namedReduction(monthCandidates, new Set(nameTokens(rearFamily)));
          if (named.length === 1) {
            finalists = named;
            usedName = true;
          } else if (named.length === 0 && monthCandidates.length > 0) {
            // Every candidate's names contradict the rear's family: a month
            // coincidence must not place the card.
            finalists = [];
          }
        }
        if (finalists.length === 1) {
          step(
            finalists[0],
            usedName ? 'expiry_month_year_and_name' : 'expiry_month_year',
            usedName ? ['expiryMonthYear', 'familyName'] : ['expiryMonthYear'],
          );
          continue;
        }
      }

      // Full DOB printed on the rear, matching exactly one profile — unless
      // the rear's own family name contradicts that profile's name.
      let byDobOnly: string | null = null;
      if (sameDob.length > 0) {
        const dobUnique = unique(sameDob.map((c) => c.id));
        if (dobUnique && rearFamily) {
          const profileTokens = nameTokensOf(dobUnique);
          const contradicts =
            [...nameTokens(rearFamily)].every((t) => !profileTokens.has(t)) && nameTokens(rearFamily).length > 0;
          byDobOnly = contradicts ? null : dobUnique;
        } else {
          byDobOnly = dobUnique;
        }
      }
      if (byDobOnly) {
        step(byDobOnly, 'dob_only', ['dob']);
        continue;
      }
      // Month/year fallback on the BIRTH month/year: unique across the corpus,
      // and the rear's own family name (when it read one) must not contradict.
      let byDobMonthYearUnique: string | null = null;
      const dobKey = rearDobKey || (ev?.dob ? looseDobKey(ev.dob) : '');
      if (dobKey) {
        const dobCandidates = [...(byDobMonthYear.get(dobKey.slice(0, 6)) ?? [])];
        const familyTokens = rearFamily ? new Set(nameTokens(rearFamily)) : null;
        let finalists = dobCandidates;
        if (familyTokens && familyTokens.size > 0) {
          const named = namedReduction(dobCandidates, familyTokens);
          if (named.length === 1) finalists = named;
          else if (named.length === 0) {
            // Every candidate's names contradict the rear's family: a birth
            // month coincidence must not place the card.
            finalists = [];
          }
        }
        if (finalists.length === 1) byDobMonthYearUnique = finalists[0];
      }
      if (byDobMonthYearUnique) {
        step(byDobMonthYearUnique, 'dob_month_year', ['dobMonthYear']);
        continue;
      }

      // Name-only: the rear read a family AND given name that together match
      // exactly one profile — this is the weakest class. It is NEVER placed on
      // its own: it is returned as needs_review with the candidate profile id
      // as a hint so a reviewer can confirm it (the owner asked for document
      // and expiry corroboration before a rear is attached).
      if (rearFamily && rearGiven) {
        const tokens = new Set([...nameTokens(rearFamily), ...nameTokens(rearGiven)]);
        const finalists = namedReduction(snapshot.groups.keys(), tokens).filter((root) => {
          const profileTokens = nameTokensOf(root);
          return (
            [...nameTokens(rearGiven)].every((t) => profileTokens.has(t)) &&
            [...nameTokens(rearFamily)].every((t) => profileTokens.has(t))
          );
        });
        if (finalists.length === 1) {
          placements.set(
            rear.occurrenceKey,
            make(null, 'name_only', ['familyName', 'givenName'], {
              rearDob,
              hints: finalists,
              reason: 'name_only_uncorroborated',
            }),
          );
          continue;
        }
      }
      placements.set(rear.occurrenceKey, make(null, null, [], { rearDob, reason: 'no_unique_match' }));
    }
    return placements;
  }

  function statusCounts(documents: DocumentRow[]) {
    let extractedCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    for (const doc of documents) {
      if (doc.status === 'extracted') extractedCount++;
      else if (doc.status === 'failed') failedCount++;
      else pendingCount++;
    }
    return { extractedCount, pendingCount, failedCount };
  }

  /**
   * Per-profile "what has been read" flags. The licence flag means a
   * format-valid driver's licence number stands on this profile's documents
   * AND is attributed to exactly one profile corpus-wide (leading-zero
   * normalized, so `038608335` and `38608335` are the same read). The card
   * flag means the licence CARD's own number was read off a card scan: a
   * format-valid `cardNumber` in the evidence of a rear occurrence placed on
   * this profile (or a format-valid card-number field on its documents).
   *
   * Also returns every root a rear occurrence was placed on at all — the
   * "licence BACK scan" evidence the identity-search filter needs, which
   * stands even when the card's own number failed its OCR check.
   */
  function readFlags(
    snapshot: GroupSnapshot,
    rears: RearLicenceEvidence[],
  ): { flags: Map<string, { licence: boolean; card: boolean }>; rearRoots: Set<string> } {
    const normLicence = (key: string) => key.replace(/^0+/, '') || '0';
    const clusterLicences = new Map<string, Set<string>>();
    const owners = new Map<string, Set<string>>();
    for (const [docId, fields] of snapshot.linkFields) {
      const root = snapshot.documentIdentity.get(docId);
      if (!root) continue;
      for (const key of licenceKeysOf(fields.licence)) {
        const set = clusterLicences.get(root) ?? new Set<string>();
        set.add(key);
        clusterLicences.set(root, set);
        // Ownership is weighed on multi-document profiles only: the measured
        // contamination pattern is ONE junk page (empty raw text, garbage
        // names) bleeding a number that a real person's 12+ documents carry.
        // A single stray page must not make a genuinely-read licence ambiguous.
        if (snapshot.groups.get(root)!.documents.length < 2) continue;
        // A profile with no given names on its head document is an OCR
        // fragment pile (surname-only), not a person: it cannot own a card
        // number. Real profiles carry a given name.
        if (!nameTokens(snapshot.groups.get(root)!.givenNames).length) continue;
        const norm = normLicence(key);
        const owned = owners.get(norm) ?? new Set<string>();
        owned.add(root);
        owners.set(norm, owned);
      }
    }
    const placements = placeRears(snapshot, rears);

    const cardRoots = new Set<string>();
    const rearRoots = new Set<string>();
    for (const rear of rears) {
      const placed = placements.get(rear.occurrenceKey);
      if (!placed?.identityId) continue;
      rearRoots.add(placed.identityId);
      const card = canonicaliseIdentifier(String(rear.evidence?.cardNumber ?? ''));
      if (card && isValidIdentifier('licence_card', card)) cardRoots.add(placed.identityId);
    }
    const flags = new Map<string, { licence: boolean; card: boolean }>();
    for (const [root, keys] of clusterLicences) {
      // The profile has read ITS licence when at least one format-valid number
      // standing on its documents is attributed corpus-wide to exactly THIS
      // profile (leading-zero normalized). Numbers contaminated onto the
      // profile from someone else's page don't count, and extras read off a
      // joint-application page don't cancel the genuine read.
      const licence =
        keys.size > 0 &&
        [...keys].some((key) => {
          const owned = owners.get(normLicence(key)) ?? new Set<string>();
          return owned.size === 1 && owned.has(root);
        });
      if (licence || cardRoots.has(root)) flags.set(root, { licence, card: cardRoots.has(root) });
    }
    for (const root of cardRoots) if (!flags.has(root)) flags.set(root, { licence: false, card: true });
    return { flags, rearRoots };
  }

  /**
   * Compose the identity-search filter flags from a profile's raw facts: the
   * aggregated document evidence, what the licence/card numbers read, and
   * whether a rear (back) card was placed on the profile.
   */
  function idEvidenceFor(
    group: IdentityGroup,
    read: { licence: boolean; card: boolean },
    rearPlaced: boolean,
  ): IdentityIdEvidence {
    const facts = group.idFacts ?? emptyIdFacts();
    let passportAus = false;
    let passportIntl = false;
    if (facts.hasPassportDoc) {
      let au = false;
      let overseas = false;
      for (const value of facts.passportValues) {
        const region = passportRegionFromValue(value);
        if (region === 'aus') au = true;
        else if (region === 'intl') overseas = true;
      }
      for (const origin of facts.originValues) {
        if (looksAustralianCitizenship(origin)) au = true;
        else if (looksOverseasOrigin(origin)) overseas = true;
      }
      passportAus = au;
      // A passport with no country prefix and no citizenship/origin signal is
      // treated as overseas: in this Australian corpus a submitted passport
      // overwhelmingly belongs to an applicant whose passport is not
      // Australian (an Australian citizen is normally evidenced by a licence
      // and Medicare instead). An explicit AU signal always wins.
      passportIntl = overseas || !au;
    }
    return {
      // BOTH sides must be evidenced, each by either the scan or the number:
      // front scan or licence number, back scan (placed rear card, a
      // rear/back-named licence scan) or the licence card number read off it.
      licenceFrontOrNumber: facts.hasLicenceDoc || read.licence,
      licenceBackOrCard: rearPlaced || read.card || facts.hasLicenceBackDoc,
      passportAus,
      passportIntl,
      medicare: facts.hasMedicareDoc,
      financials: facts.hasFinancialDoc,
    };
  }

  function toSummary(
    identityId: string,
    group: IdentityGroup,
    read: { licence: boolean; card: boolean } = { licence: false, card: false },
    rearPlaced = false,
  ): IdentitySummary {
    const { extractedCount, pendingCount, failedCount } = statusCounts(group.documents);
    const givenNames = titleCase(group.givenNames);
    const familyName = titleCase(group.familyName);
    const photos = photosForGroup(group);
    const primary = photos.find((p) => p.verified) ?? photos[0] ?? null;
    return {
      identityId,
      givenNames,
      familyName,
      fullName: `${givenNames} ${familyName}`.trim(),
      dob: group.dob,
      documentCount: group.documents.length,
      extractedCount,
      pendingCount,
      failedCount,
      thumbnailUrl: primary?.url ?? null,
      photoCount: photos.length,
      previewDocuments: group.documents
        .slice(0, 8)
        .map((d) => ({ id: d.id, filename: d.filename, mimeType: d.mime_type, status: d.status })),
      mergedIdentityIds: [...group.memberIds],
      licencesRead: read,
      idEvidence: idEvidenceFor(group, read, rearPlaced),
      searchText: group.searchText ?? '',
    };
  }

  function identitySummaries(
    groups: Map<string, IdentityGroup>,
    flags: Map<string, { licence: boolean; card: boolean }> = new Map(),
    rearRoots: Set<string> = new Set(),
  ): IdentitySummary[] {
    const summaries = Array.from(groups.entries()).map(([id, group]) =>
      toSummary(id, group, flags.get(id), rearRoots.has(id)),
    );
    summaries.sort(
      (a, b) =>
        a.familyName.localeCompare(b.familyName) ||
        a.givenNames.localeCompare(b.givenNames) ||
        a.dob.localeCompare(b.dob),
    );
    return summaries;
  }

  function sortedUnassigned(unassigned: UnassignedDocument[]): UnassignedDocument[] {
    return unassigned.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }

  /**
   * Build the identities and the first page of unassigned documents from one
   * consistent database snapshot. The API uses this instead of calling the
   * two legacy list methods independently, which used to scan the database
   * twice and briefly expose mismatched counts while the second scan ran.
   */
  function listIdentitiesAndUnassigned(unassignedLimit = 200, unassignedOffset = 0, rears: RearLicenceEvidence[] = []) {
    const built = builtGroups();
    const { groups, unassigned, clusterIdentifiers, attachedDocumentIds } = built;
    const { flags, rearRoots } = readFlags(built, rears);
    const allUnassigned = sortedUnassigned(unassigned);
    const start = Math.max(0, unassignedOffset);
    const limit = Math.max(0, unassignedLimit);
    const unassignedByStatus: Record<string, number> = {};
    for (const document of allUnassigned) {
      unassignedByStatus[document.status] = (unassignedByStatus[document.status] ?? 0) + 1;
    }
    // Count, but never merge, same-name/different-DOB clusters. They may be
    // different people; consolidation only folds same-DOB spelling variants,
    // identifier-backed maiden/married variants, and single-digit DOB slips.
    const byName = new Map<string, Set<string>>();
    for (const group of groups.values()) {
      const key = `${normalizeText(group.familyName)}|${normalizeText(group.givenNames)}`;
      const dobs = byName.get(key) ?? new Set<string>();
      dobs.add(normalizeDob(group.dob));
      byName.set(key, dobs);
    }
    const possibleSameNameDifferentDobGroups = [...byName.values()].filter((dobs) => dobs.size > 1).length;
    // Identifier hygiene for the operator: a format-valid government number
    // claimed by more than one profile is contamination (a joint application
    // or a reference document), reported rather than acted on.
    const identifierToClusters = new Map<string, Set<string>>();
    for (const [root, ids] of clusterIdentifiers) {
      for (const identifier of ids) {
        const set = identifierToClusters.get(identifier) ?? new Set<string>();
        set.add(root);
        identifierToClusters.set(identifier, set);
      }
    }
    const identifierConflicts = [...identifierToClusters.values()].filter((set) => set.size > 1).length;
    return {
      identities: identitySummaries(groups, flags, rearRoots),
      unassigned: allUnassigned.slice(start, start + limit),
      unassignedTotal: allUnassigned.length,
      unassignedByStatus,
      unassignedOffset: start,
      unassignedHasMore: start + limit < allUnassigned.length,
      diagnostics: {
        exactIdentityBuckets: [...groups.values()].reduce((n, g) => n + g.memberIds.length, 0),
        consolidatedIdentities: groups.size,
        possibleSameNameDifferentDobGroups,
        exactKeyCollisions: 0,
        identifierAttachedDocuments: attachedDocumentIds.length,
        identifierConflicts,
      },
    };
  }

  function listIdentities(): IdentitySummary[] {
    // One build for the groups AND the read-flags: rebuilding between the two
    // used to double the scan cost and could disagree under a concurrent write.
    const built = builtGroups();
    const { flags, rearRoots } = readFlags(built, []);
    return identitySummaries(built.groups, flags, rearRoots);
  }

  function listUnassigned(): UnassignedDocument[] {
    return sortedUnassigned(builtGroups().unassigned);
  }

  function getIdentityDetail(
    requestedId: string,
    rears: RearLicenceEvidence[] = [],
  ): (IdentityDetail & { rearLicences: PlacedRearLicence[] }) | undefined {
    const snapshot = builtGroups();
    const { groups, alias } = snapshot;
    // A merged-away exact id (old bookmark, sidecar row) resolves to its profile.
    const identityId = alias.get(requestedId) ?? requestedId;
    const group = groups.get(identityId);
    if (!group) return undefined;

    const documents: IdentityDocumentDetail[] = group.documents.map((document) => {
      const extraction = latestExtraction(document.id);
      const full = extraction ? (extractionRepo.getFullResult(extraction.id) ?? null) : null;
      const documentKind = classifyDocument({
        filename: document.filename,
        fieldNames: (full?.fields ?? []).filter((f) => f.correctedValue ?? f.value).map((f) => f.name),
        rawText: full?.rawText,
        modelType: (full?.metadata as { documentType?: unknown } | undefined)?.documentType,
      });
      return { document, extraction: full, documentKind };
    });

    // One row per field name: prefer an approved value over an unapproved one,
    // then the highest-confidence value, so the breakdown shows the value a
    // reviewer actually vouched for whenever one exists.
    const bestByField = new Map<string, IdentityFieldEntry>();
    for (const { document, extraction } of documents) {
      if (!extraction) continue;
      for (const f of extraction.fields) {
        const effective = f.correctedValue ?? f.value;
        if (!effective) continue;
        const candidate: IdentityFieldEntry = {
          name: f.name,
          value: effective,
          confidence: f.confidence,
          approved: f.approved,
          documentId: document.id,
          documentFilename: document.filename,
        };
        const existing = bestByField.get(f.name);
        if (
          !existing ||
          (candidate.approved && !existing.approved) ||
          (candidate.approved === existing.approved && candidate.confidence > existing.confidence)
        ) {
          bestByField.set(f.name, candidate);
        }
      }
    }

    const placements = placeRears(snapshot, rears);
    const { flags, rearRoots } = readFlags(snapshot, rears);
    const placedRearLicences = applyPlacements(rears, placements).filter((r) => r.identityId === identityId);
    const keyIdentifiers = mergeRearLicenceCardIdentifiers(keyIdentifiersFor(documents), placedRearLicences);
    const readState = flags.get(identityId) ?? { licence: false, card: false };
    const summary = toSummary(
      identityId,
      group,
      {
        licence: readState.licence,
        card: readState.card || keyIdentifiers.some((k) => k.kind === 'licence_card' && k.tier !== 'format_fail'),
      },
      rearRoots.has(identityId),
    );
    return {
      ...summary,
      documents,
      fieldBreakdown: Array.from(bestByField.values()).sort(byCatalogueOrder),
      photos: photosForGroup(group),
      rearLicences: placedRearLicences,
      keyIdentifiers,
      creditScore: creditScoreFor(documents),
      currentAddress: currentAddressFor(documents),
      employment: employmentFor(documents),
    };
  }

  /** Every rear-licence row with its current, live placement (see placeRears). */
  function placeRearLicences(rears: RearLicenceEvidence[]): PlacedRearLicence[] {
    return applyPlacements(rears, placeRears(builtGroups(), rears));
  }

  return {
    listIdentities,
    listUnassigned,
    listIdentitiesAndUnassigned,
    getIdentityDetail,
    placeRearLicences,
    invalidateGroups,
  };
}

export type IdentityService = ReturnType<typeof createIdentityService>;
