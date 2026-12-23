/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type FieldCategory =
  'identity' | 'residential' | 'contact' | 'employment' | 'income' | 'expenses' | 'assets_liabilities' | 'facility';

export interface AustralianAddressStructure {
  rawAddress: string;
  unitOrLevel?: string;
  streetNumber: string;
  streetName: string;
  streetType: string;
  suburb: string;
  state: 'NSW' | 'VIC' | 'QLD' | 'WA' | 'SA' | 'TAS' | 'ACT' | 'NT' | 'UNKNOWN';
  postcode: string;
  gnafConfidenceScore: number;
  isPostcodeStateCoherent: boolean;
}

export interface ContextualDisambiguationMeta {
  disambiguationStrategy:
    | 'PROXIMITY_WEIGHTING'
    | 'SECTION_AFFINITY'
    | 'KEYWORD_PROXIMITY_HEURISTIC'
    | 'REGEX_EXACT'
    | 'REGEX_STRUCTURAL_MATCH';
  sectionContext?: string;
  competingCandidatesCount?: number;
  spatialLineOffset?: number;
  nlpResolved: boolean;
  notes?: string;
}

export interface BankFieldDefinition {
  id: string;
  number: number;
  name: string;
  label: string;
  category: FieldCategory;
  maxToleranceRegex: string;
  /** When set, maxToleranceRegex is a VALUE pattern and this is the LABEL pattern that must precede it. */
  labelRegex?: string;
  description: string;
  targetDataType: 'text' | 'date' | 'currency' | 'number' | 'email' | 'phone' | 'identifier';
  exampleLabels: string[];
  sampleExtractedValue: string;
}

export interface AustralianValidationDetail {
  ruleCode:
    | 'AU_DOB_FORMAT'
    | 'AU_POSTCODE_4DIGIT'
    | 'AU_ABN_MOD89'
    | 'AU_BSB_FORMAT'
    | 'AU_PHONE_FORMAT'
    | 'AU_TFN_MOD11'
    | 'AU_ACN_MOD10'
    | 'AU_MEDICARE_MOD10'
    | 'AU_CARD_LUHN'
    | 'AU_GENERAL';
  ruleName: string;
  isValid: boolean;
  message: string;
  canonicalValue?: string;
  details?: Record<string, unknown>;
}

export interface ExtractionResult {
  fieldId: string;
  fieldName: string;
  category: FieldCategory;
  matchedAnchor: string | null;
  extractedValue: string | null;
  confidence: number;
  matchIndex: number;
  regexPattern: string;
  status: 'matched' | 'missing' | 'ambiguous';
  contextSnippet?: string;
  isValid?: boolean;
  validationMessage?: string;
  canonicalValue?: string;
  validationDetails?: AustralianValidationDetail;
  parsedStructure?: AustralianAddressStructure;
  disambiguation?: ContextualDisambiguationMeta;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  timestamp: string;
}

export interface ServiceAvailabilityResponse {
  service: 'ocr_worker' | 'dgx_worker';
  mode: 'live' | 'unconfigured';
  available: boolean;
  reason?: string;
  configuredAt?: string;
}

export interface DocumentCountResponse {
  count: number;
  byStatus: Record<string, number>;
  criticalInvalid?: number;
}

export interface JobCountResponse {
  count: number;
  byStatus: Record<string, number>;
  queued: number;
  processing: number;
}

/** A document registered via POST /api/documents, as returned by the DB-backed document/job pipeline. */
export interface LocalDocument {
  id: string;
  filename: string;
  original_path: string;
  content_hash: string | null;
  mime_type: string | null;
  status: string;
  uploaded_at: string;
}

export interface LocalJob {
  id: string;
  document_id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
}

export interface DocumentPreview {
  id: string;
  filename: string;
  mimeType: string | null;
  status: string;
}

/** A person, as grouped by GET /api/identities from documents sharing given_names + family_name + date_of_birth. */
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
  /** Exact-key ids merged into this group (the group's own id first). */
  mergedIdentityIds: string[];
  /**
   * What has been READ for this one person: a format-valid driver's licence
   * number attributed to exactly this identity, and the licence card number
   * read off the card itself (an assigned rear occurrence whose document OCR
   * carries the card's number).
   */
  licencesRead?: { licence: boolean; card: boolean };
  /**
   * ID-type evidence behind the identity-search filter chips (IdentitiesView).
   * The licence requirement is BOTH sides: (front scan or number read) AND
   * (back scan or card number read).
   */
  idEvidence?: IdentityIdEvidence;
  /** Reviewer workflow flag: this identity's review is finished. */
  done?: boolean;
  /**
   * Lowercase haystack of every detail this identity features (name, DOB,
   * filenames, all extracted field values, identifier keys) — the identity
   * search matches every query token against it.
   */
  searchText?: string;
}

/** Server-computed ID-type evidence for the identity search filters. */
export interface IdentityIdEvidence {
  /** A licence front scan or a licence number read for this person. */
  licenceFrontOrNumber: boolean;
  /** A licence back scan (a placed rear card) or the card number read off it. */
  licenceBackOrCard: boolean;
  /** Passport evidence positively identified as Australian. */
  passportAus: boolean;
  /** Passport evidence that is overseas (or of unconfirmed origin). */
  passportIntl: boolean;
  /** A Medicare card scan or a Medicare number read. */
  medicare: boolean;
  /** Financial or credit documents (statements, payslips, tax, bills, loans, BSB/account/credit score). */
  financials: boolean;
}

/** One extracted head photo (face crop) attributed to an identity or document. */
export interface IdentityPhoto {
  crop: string;
  url: string;
  relPath?: string;
  documentId: string;
  identityId: string | null;
  assignmentState: 'assigned' | 'unassigned' | 'needs_review';
  document: string;
  page: number;
  bbox: number[];
  verified: boolean;
  /** Present only in private service data; API responses omit source paths. */
  source?: string;
}

/** Evidence read from the rear card crop itself (all optional). */
export interface RearEvidence {
  expiryFull?: string;
  expiryMonth?: number;
  expiryYear?: number;
  licenceNumber?: string;
  cardNumber?: string;
  familyName?: string;
  givenName?: string;
  dob?: string;
  state?: string;
  source?: string;
}

/** Rear-side driver-licence evidence, kept separate from headshots. */
export interface RearLicenceEvidence {
  occurrenceKey: string;
  documentId: string | null;
  identityId: string | null;
  assignmentState: 'assigned' | 'unassigned' | 'needs_review';
  verificationState: 'verified' | 'needs_review';
  document: string;
  page: number;
  part: string;
  cardUrl: string;
  pageUrl: string;
  cardAsset: string;
  pageAsset: string;
  bbox: number[];
  modelDecision: string;
  modelConfidence: number | null;
  evidence?: RearEvidence;
  /** Why the rear is on this profile (live placement, e.g. 'expiry_month_year'). */
  assignmentBasis?: RearAssignmentBasis | null;
  /** Evidence field NAMES the placement used (never values). */
  assignmentEvidence?: string[];
  /** Candidate profile ids for a demoted name-only match. */
  assignmentHints?: string[];
  assignmentReason?: string | null;
  /** DOB printed on the rear (day-first key or ''). */
  rearDob?: string;
}

export type RearAssignmentBasis =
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
  | 'name_only';

/** A queued/extracted document that has no reliable family_name + date_of_birth to group by yet. */
export interface UnassignedDocument {
  id: string;
  filename: string;
  mimeType: string | null;
  status: string;
  uploadedAt: string;
  /** Head photos found in this document (e.g. a passport scan with no name+DOB yet). */
  photos: IdentityPhoto[];
}

export interface IdentityFieldEntry {
  name: string;
  value: string;
  confidence: number;
  approved: boolean;
  documentId: string;
  documentFilename: string;
}

export interface IdentityDocumentDetail {
  document: LocalDocument;
  extraction: {
    id: string;
    version: number;
    documentId: string;
    rawText: string | null;
    fields: Array<{
      name: string;
      value: string | null;
      confidence: number;
      sourceSection: string | null;
      validated: boolean;
      validationStatus: 'valid' | 'invalid' | 'warning' | 'pending';
      correctedValue: string | null;
      approved: boolean;
      category?: FieldCategory;
    }>;
    metadata: { extractionVersion: number; createdAt: string; engineUsed?: string; passes?: unknown[] };
  } | null;
  /** Profile section this document belongs in (server/services/documentKind.ts). */
  documentKind?: string;
}

/**
 * Verification tier for a key identifier (passport / driver's licence).
 * `triple_checked` means the value passed the Australian format check AND was read from
 * two or more independent source documents; `single_source` passed the format check but
 * was only seen once; `format_fail` did not match the expected shape and is shown so a
 * reviewer can correct it rather than having it silently hidden.
 */
export type IdentifierTier = 'triple_checked' | 'single_source' | 'format_fail';

export interface KeyIdentifier {
  kind: 'passport' | 'licence' | 'licence_card' | 'medicare' | 'card';
  label: string;
  /** The value exactly as extracted (may include a country prefix or spaces). */
  value: string;
  /** `value` reduced to letters+digits: what the format check compares. */
  canonical: string;
  tier: IdentifierTier;
  /** Plain-English meaning of the tier, ready to display. */
  explanation: string;
  /** How many distinct source documents produced this same canonical value. */
  sourceCount: number;
  /** The exact source files, so the value can be traced back and eyeballed. */
  sources: Array<{
    documentId: string;
    filename: string;
    mimeType?: string;
    /** Server-persisted automatic normalized bbox (0..1) of the identifier on the page image. */
    bbox?: { x: number; y: number; w: number; h: number };
    /** Generator label for `bbox`, e.g. 'auto-tesseract'. */
    bboxSource?: string;
    /** Optional direct preview URL (e.g. a rear-licence card crop instead of a page). */
    previewUrl?: string;
    previewLabel?: string;
  }>;
}

/** The person's current residential address, promoted to Tier 1 on the profile page. */
export interface IdentityAddressSummary {
  value: string;
  sourceField?: string;
  documentId?: string;
  documentFilename?: string;
}

/**
 * The person's work sub-heading: current job title + company, deciphered from
 * the extracted fields or, when those are absent, from document text lines.
 */
export interface IdentityEmploymentSummary {
  jobTitle: string;
  company: string;
  employmentStatus: string;
  documentId?: string;
  documentFilename?: string;
  decipheredFromText?: boolean;
}

/** The credit score the identity page promotes to a top-level heading. */
export interface CreditScoreSummary {
  value: string;
  documentId: string;
  filename: string;
}

export interface UnassignedEvidenceItem {
  evidenceId: string;
  kind: 'headshot' | 'rear_licence';
  documentId: string | null;
  document: string;
  page: number;
  assignmentState: 'assigned' | 'unassigned' | 'needs_review';
  verificationState: 'verified' | 'needs_review';
  url?: string;
  cardUrl?: string;
  pageUrl?: string;
  modelDecision?: string;
  /** Advisory face-match suggestion; a human must confirm every assignment. */
  faceSuggestion?: {
    suggestedIdentityId: string;
    runnerUpIdentityId?: string;
    similarity: number;
    margin: number;
    model: string;
    /** 'strong' | 'suggested' | 'ambiguous' — ambiguous shares a reference page with another profile. */
    tier: string;
    meetsThreshold: boolean;
  } | null;
}

export interface IdentityDetail extends IdentitySummary {
  documents: IdentityDocumentDetail[];
  fieldBreakdown: IdentityFieldEntry[];
  /** Every head photo extracted across this person's documents (verified first). */
  photos: IdentityPhoto[];
  /** Verified rear-side driver-licence evidence attached by source document. */
  rearLicences: RearLicenceEvidence[];
  /**
   * Passport and driver's-licence values with their verification tier, corroboration
   * count and exact source files. Promoted on the identity page; every other extracted
   * field stays in `fieldBreakdown`.
   */
  keyIdentifiers: KeyIdentifier[];
  creditScore: CreditScoreSummary | null;
  /** Current residential address promoted to Tier 1 (null when none was extracted). */
  currentAddress?: IdentityAddressSummary | null;
  /** Work sub-heading: current job title and company (attempted from fields then raw text). */
  employment?: IdentityEmploymentSummary | null;
}

/** Raw `fields` row shape, as returned by GET /api/extractions/:id/fields. */
export interface ReviewField {
  id: string;
  field_name: string;
  field_value: string | null;
  confidence: number;
  validation_status: string;
  corrected_value: string | null;
  approved: number;
}

export interface PinnedDependency {
  name: string;
  version: string;
  ecosystem: 'npm' | 'pypi' | 'system';
  license: string;
  integrityHash?: string;
  commercialUseAllowed: boolean;
  copyleft?: boolean;
  notes?: string;
}

export interface DependencyLicenseManifest {
  manifestVersion: string;
  generatedAt: string;
  nodeRuntime: {
    minimumVersion: string;
    targetVersion: string;
    dependencies: PinnedDependency[];
    devDependencies: PinnedDependency[];
  };
  pythonRuntime: {
    minimumVersion: string;
    targetVersion: string;
    productionDependencies: PinnedDependency[];
    screenedResearchDependencies: PinnedDependency[];
  };
  nativeTools: {
    tools: PinnedDependency[];
  };
  licenseSummary: {
    totalDirectDependencies: number;
    commercialPermissiveCount: number;
    copyleftCountInProduction: number;
    screenedConditionalCount: number;
  };
}

/**
 * Medicare index — one deduplicated patient from the full archive PHI
 * extraction, as served by GET /api/medicare/patients.
 *
 * `name_status` matters: 'form_label' means the extractor captured a form
 * heading ("PATIENT DETAILS") rather than a person, and 'suspect' means the
 * name looks like a sentence fragment. Both are kept (nothing is dropped) but
 * must be shown as unverified rather than as a patient's name.
 */
export interface MedicarePatient {
  patient_id: string;
  full_name: string;
  name_display: string;
  name_status: 'ok' | 'suspect' | 'form_label' | 'missing' | string;
  name_flags: string;
  title: string;
  surname: string;
  given_name: string;
  middle_names: string;
  dob_iso: string;
  sex: string;
  medicare_number: string;
  /** '' when the number has no verifiable checksum, 1 when verified, 0 when it failed. */
  medicare_valid: '' | 0 | 1;
  medicare_len: number;
  medicare_flags: string;
  mrn: string;
  phone: string;
  email: string;
  address_full: string;
  suburb: string;
  state: string;
  postcode: string;
  referrer: string;
  tests: string;
  diagnoses: string;
  expiry_tokens: string;
  expiry_best_word: string;
  /** Normalised ISO date, or '' when the source date could not be resolved. */
  expiry_best_date: string;
  expiry_best_raw: string;
  expiry_best_precision: string;
  has_expiry: number;
  record_count: number;
  confidence_best: string;
  doc_dates_range: string;
  source_files: string;
  needs_review: number;
  name_suspect: number;
  completeness: number;
  /** True when this complete patient carries an effective unexpired expiry. */
  expiry_featured?: boolean;
  /** True once this patient is marked in Tracked Afterpay Use. */
  afterpay_used?: boolean;
  afterpay_used_at?: string | null;
  sources: string[];
}

/** One persistent Tracked Afterpay Use record from the Medicare tab. */
export interface MedicareAfterpayRecord {
  patient_id: string;
  medicare_number: string;
  full_name: string;
  dob_iso: string;
  expiry_best_date: string;
  expiry_display: string;
  address_full: string;
  suburb: string;
  state: string;
  postcode: string;
  used_at: string;
}

export interface MedicareAfterpayState {
  used: number;
  /** Retained unused profiles (the remaining Afterpay display count). */
  available: number;
  /** Strict-eligible unused rows emitted before the fallback retained pool. */
  eligible: number;
  records: MedicareAfterpayRecord[];
}

export interface MedicareSummary {
  loaded: boolean;
  loadedAt: string | null;
  sourcePath: string;
  /** Runtime source diagnostics; these are aggregate metadata, never patient values. */
  sourceExists: boolean;
  sourceBytes: number | null;
  sourceModifiedAt: string | null;
  patients: number;
  withMedicare: number;
  medicareVerified: number;
  medicareFailed: number;
  medicareUnverifiable: number;
  withoutMedicare: number;
  withExpiry: number;
  /** Rows loaded into SQLite after retention filtering (complete + partial profiles). */
  retainedPatients: number;
  /** Complete rows: Medicare number + DOB + usable cleaned full name. */
  completePatients: number;
  completeWithExpiry: number;
  completeWithoutExpiry: number;
  completeVerified: number;
  completeExpiringSoon: number;
  completeExpired: number;
  /** Retained non-complete profiles (shown after complete profiles). */
  partialPatients: number;
  /** Legacy field: non-retained rows are filtered out before/at import, not hidden here. */
  excludedIncomplete: number;
  /**
   * Expiry counts are at MONTH granularity, matching the owner's MM/YY rule: the current
   * month is not "expired", and "expiring soon" means this month plus the next three.
   * Relative measures use the effective (five-year rolled-forward) expiry.
   */
  expiringSoon: number;
  expired: number;
  /**
   * How raw expiry values were judged by the owner's rule: only `MM/YY` or `MM/YYYY`
   * between 09/2026 and 09/2031 inclusive is valid. `rejected` values were cleared at
   * import and are never displayed anywhere.
   */
  expiryCensus: {
    valid: number;
    absent: number;
    malformed: number;
    beforeWindow: number;
    afterWindow: number;
    rejected: number;
  };
  needsReview: number;
  nameStatus: Record<string, number>;
  sexBreakdown: Record<string, number>;
  stateBreakdown: Record<string, number>;
  recordTotal: number;
  distinctMedicareNumbers: number;
  /** Tracked Afterpay Use: marked records, retained unused profiles, and
   *  strict-first unused rows (complete + checksum-verified + effective unexpired expiry). */
  afterpayUsed?: number;
  /** Retained unused profiles (complete + useful partial). */
  afterpayAvailable?: number;
  /** Strict-eligible unused rows emitted before the fallback retained pool. */
  afterpayEligible?: number;
  sortableColumns: string[];
}

export interface MedicareQueryResponse {
  rows: MedicarePatient[];
  total: number;
  limit: number;
  offset: number;
  sort: string;
  dir: 'asc' | 'desc';
}

/** Stage 6 — server bind/lifecycle configuration contract. */
export interface ServerLifecycleConfig {
  port: number;
  host: string;
  shutdownTimeoutMs: number;
  drainSockets: boolean;
  onShutdown: () => Promise<void>;
}

/** Stage 6 — validated runtime environment snapshot (secrets never logged). */
export interface LoadedEnvConfig {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  host: string;
  databasePath: string;
  storageRoot: string;
  jwtSecret?: string;
  shutdownTimeoutMs: number;
}
