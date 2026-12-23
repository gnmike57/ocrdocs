/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Medicare index service.
 *
 * Imports `data/medicare_index.json` (the retained output of the archive PHI
 * pipeline) into the `medicare_patients` / `medicare_patient_sources` tables,
 * then serves the whole retained index as a searchable, filterable, sortable
 * page. Complete profiles and useful partial profiles are retained; strictly
 * empty/unusable rows are excluded at import.
 *
 * The import is fingerprint-guarded: boot only rewrites the tables when the
 * JSON actually changed, so restarts stay fast and the loaded set is always
 * traceable to one build of the source data.
 *
 * IMPORTANT: this data is real patient PHI. The service never logs field
 * values, and the index path is treated as private data.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { resolve } from 'path';
import type { Database as DatabaseType } from 'better-sqlite3';
import {
  advanceExpiredExpiry,
  canonicalExpiry,
  censusExpiries,
  displayEffectiveExpiry,
  MEDICARE_VALIDITY_YEARS,
  monthsUntilEffectiveExpiry,
  type ExpiryCensus,
} from '../../src/utils/medicareExpiry';
import { cleanMedicareName } from '../../src/utils/medicareName';
import {
  cleanMedicareAddress,
  cleanMedicareFreeText,
  parseMedicareAddressLocation,
} from '../../src/utils/medicareFields';

const DEFAULT_INDEX_PATH = 'data/medicare_index.json';

/**
 * Bumped whenever the import TRANSFORM changes, not just the source file.
 *
 * The import is guarded by a fingerprint of the source JSON. Without a rule version, a
 * change to the expiry rule (or any other import behaviour) would leave an already-synced
 * table untouched -- the JSON is byte-identical, so the guard would skip the work and the
 * database would keep serving values the current code would reject. That happened once:
 * tightening the expiry window produced no change on screen until this was noticed.
 */
const MEDICARE_IMPORT_RULE_VERSION = 9;

export interface MedicareIndexRow {
  patient_id: string;
  full_name?: string;
  name_display?: string;
  name_status?: string;
  name_flags?: string;
  title?: string;
  surname?: string;
  given_name?: string;
  middle_names?: string;
  dob_iso?: string;
  sex?: string;
  medicare_number?: string;
  medicare_valid?: string | number | null;
  medicare_len?: string | number;
  medicare_flags?: string;
  mrn?: string;
  phone?: string;
  email?: string;
  address_full?: string;
  suburb?: string;
  state?: string;
  postcode?: string;
  referrer?: string;
  tests?: string;
  diagnoses?: string;
  expiry_tokens?: string;
  expiry_best_word?: string;
  expiry_best_date?: string;
  expiry_best_raw?: string;
  expiry_best_precision?: string;
  has_expiry?: string | number;
  /** Set by the importer when a stored expiry was rejected by the owner's window rule. */
  expiry_rejected?: string | number;
  record_count?: string | number;
  confidence_best?: string;
  doc_dates_range?: string;
  source_files?: string;
  needs_review?: string | number;
  name_suspect?: string | number;
  completeness?: string | number;
  /** Set by the query's correlated subquery when this person is marked used for Afterpay. */
  afterpay_used_at?: string | null;
}

export interface MedicarePatient extends MedicareIndexRow {
  /** True when this complete patient carries an accepted, unexpired expiry. */
  expiry_featured?: boolean;
  afterpay_used?: boolean;
  afterpay_used_at?: string | null;
  sources: string[];
}

/** One persistent Tracked Afterpay Use record shown in the Medicare tab history. */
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
  /** Strict-eligible unused rows emitted first by the generator (kept for API compatibility). */
  eligible: number;
  records: MedicareAfterpayRecord[];
}

export interface MedicareSummary {
  loaded: boolean;
  loadedAt: string | null;
  sourcePath: string;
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
  /** Legacy field: non-retained rows are removed from the source index, not hidden here. */
  excludedIncomplete: number;
  /**
   * Expiry counts are at MONTH granularity, matching the owner's MM/YY rule: the current
   * month is never "expired", and "expiring soon" means this month plus the next three.
   */
  expiringSoon: number;
  expired: number;
  /**
   * How raw expiry values were judged by the owner's rule (MM/YY or MM/YYYY, 09/2026 to
   * 09/2031). `rejected` is the number that were cleared and are never displayed.
   */
  expiryCensus: ExpiryCensus;
  needsReview: number;
  nameStatus: Record<string, number>;
  sexBreakdown: Record<string, number>;
  stateBreakdown: Record<string, number>;
  recordTotal: number;
  distinctMedicareNumbers: number;
  /** Tracked Afterpay Use: marked records, retained unused profiles and strict-first unused rows. */
  afterpayUsed: number;
  /** Retained unused profiles (complete + useful partial). */
  afterpayAvailable: number;
  /** Strict-eligible unused rows emitted first by the generator (kept for API compatibility). */
  afterpayEligible: number;
}

export interface MedicareQuery {
  q?: string;
  medicareState?: 'all' | 'verified' | 'failed' | 'unverifiable' | 'absent';
  nameStatus?: 'all' | 'ok' | 'suspect' | 'form_label' | 'missing';
  expiryState?: 'all' | 'with' | 'without' | 'expired' | 'expiring_soon';
  sex?: string;
  state?: string;
  needsReview?: 'all' | 'only' | 'clean';
  afterpayState?: 'all' | 'unused' | 'used';
  sort?: string;
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface MedicareQueryResult {
  rows: MedicarePatient[];
  total: number;
  limit: number;
  offset: number;
  sort: string;
  dir: 'asc' | 'desc';
}

const SORTABLE = new Set([
  'patient_id',
  'full_name',
  'name_display',
  'surname',
  'given_name',
  'dob_iso',
  'sex',
  'medicare_number',
  'medicare_len',
  'mrn',
  'suburb',
  'state',
  'postcode',
  'expiry_best_date',
  'record_count',
  'completeness',
  'needs_review',
  'medicare_valid',
]);

const MAX_LIMIT = 500;

/**
 * The Medicare tab only lists patients that carry ALL of a Medicare number, a DOB and a
 * usable full name (`name_status = 'ok'` — not a form heading or a sentence fragment).
 * Applied unconditionally to the list, the CSV export, the summary counts and the detail
 * route so every reader agrees on the same population.
 */
export const MEDICARE_COMPLETE_ROW_SQL =
  "medicare_number <> '' AND dob_iso <> '' AND name_status = 'ok' AND full_name <> ''";

/** Same completeness rule evaluated in JS over one row. */
export function isCompleteMedicareRow(row: Partial<MedicareIndexRow> | null | undefined): boolean {
  if (!row) return false;
  return Boolean(
    String(row.medicare_number ?? '').trim() &&
      String(row.dob_iso ?? '').trim() &&
      String(row.full_name ?? '').trim() &&
      String(row.name_status ?? '') === 'ok',
  );
}

function nonEmptyField(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

/** A name clue is any retained raw name part or an email address. */
export function hasMedicareNameClue(row: Partial<MedicareIndexRow> | null | undefined): boolean {
  if (!row) return false;
  return [
    row.full_name,
    row.name_display,
    row.title,
    row.surname,
    row.given_name,
    row.middle_names,
    row.email,
  ].some(nonEmptyField);
}

/**
 * The Medicare tab lists all retained profiles: complete rows (Medicare number + DOB
 * + usable cleaned full name) OR useful partial rows carrying a Medicare number, any
 * name clue (raw name part or email) and any non-empty expiry token. Strictly
 * empty/unusable rows fail this predicate and are excluded at import and by the
 * source index.
 */
export const MEDICARE_RETAINED_ROW_SQL =
  `((${MEDICARE_COMPLETE_ROW_SQL}) OR (medicare_number <> '' AND expiry_tokens <> '' AND (` +
  "full_name <> '' OR name_display <> '' OR title <> '' OR surname <> '' OR given_name <> '' OR middle_names <> '' OR email <> '')))";

/** Backwards-compatible alias: "listed" now means retained on the Medicare tab. */
export const MEDICARE_LISTED_ROW_SQL = MEDICARE_RETAINED_ROW_SQL;

/** Local first-of-month cutoff used for month-granularity expiry comparisons in SQL. */
const MEDICARE_EXPIRY_MONTH_START_SQL = "date('now', 'localtime', 'start of month')";

/**
 * Runtime effective stored expiry: the same five-year roll-forward as
 * `advanceExpiredExpiry`, expressed in SQL so filters, ordering and strict
 * eligibility agree with the JS/UI view as calendar months pass.
 *
 * The importer already stores the rolled-forward value; this keeps long-running
 * deployments correct without waiting for a re-import. The chain covers up to
 * 20 five-year periods (100 years) beyond the stored value.
 */
function buildEffectiveExpirySql(column = 'expiry_best_date'): string {
  const maxSteps = 20;
  let chain = `date(${column}, '+${maxSteps * MEDICARE_VALIDITY_YEARS} years')`;
  for (let step = maxSteps - 1; step >= 1; step -= 1) {
    const shifted = `date(${column}, '+${step * MEDICARE_VALIDITY_YEARS} years')`;
    chain = `CASE WHEN ${shifted} >= ${MEDICARE_EXPIRY_MONTH_START_SQL} THEN ${shifted} ELSE ${chain} END`;
  }
  return `CASE WHEN ${column} = '' THEN '' WHEN ${column} >= ${MEDICARE_EXPIRY_MONTH_START_SQL} THEN ${column} ELSE (${chain}) END`;
}

const MEDICARE_EFFECTIVE_EXPIRY_SQL = buildEffectiveExpirySql();

/**
 * Strict-first Afterpay pool: complete profile, checksum-verified Medicare number,
 * and an accepted, effective unexpired expiry. Strict-eligible rows are emitted
 * first by the generator; the remaining retained rows follow in quality order.
 *
 * Expiry is compared at MONTH granularity using local time, matching the owner's
 * MM/YY rule: an expiry in the current month is NOT expired. Expired in-window
 * expiries are rolled forward in five-year steps (effective expiry), so renewing
 * a card keeps it eligible instead of dropping it out of the pool.
 */
export const MEDICARE_AFTERPAY_ELIGIBLE_ROW_SQL =
  `(${MEDICARE_COMPLETE_ROW_SQL} AND medicare_valid = 1 AND has_expiry = 1 AND expiry_best_date <> '' ` +
  `AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} >= ${MEDICARE_EXPIRY_MONTH_START_SQL})`;

/**
 * Ordering tiers, richest profiles first:
 *   0 complete + unexpired effective expiry
 *   1 complete + past canonical expiry (defensive; effective expiry rolls forward)
 *   2 complete + no canonical expiry
 *   3 partial + unexpired effective expiry
 *   4 partial + past canonical expiry (defensive; effective expiry rolls forward)
 *   5 partial + no canonical expiry
 */
const MEDICARE_PROFILE_TIER_SQL = `CASE
  WHEN ${MEDICARE_COMPLETE_ROW_SQL} AND expiry_best_date <> '' AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} >= ${MEDICARE_EXPIRY_MONTH_START_SQL} THEN 0
  WHEN ${MEDICARE_COMPLETE_ROW_SQL} AND expiry_best_date <> '' THEN 1
  WHEN ${MEDICARE_COMPLETE_ROW_SQL} THEN 2
  WHEN expiry_best_date <> '' AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} >= ${MEDICARE_EXPIRY_MONTH_START_SQL} THEN 3
  WHEN expiry_best_date <> '' THEN 4
  ELSE 5
END`;

/** Tiebreaker inside a tier: count of useful non-empty profile fields. */
const MEDICARE_PROFILE_RICHNESS_SQL = `(
  (CASE WHEN trim(full_name) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(dob_iso) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(medicare_number) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(sex) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(email) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(phone) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(address_full) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(suburb) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(state) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(postcode) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(expiry_best_date) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN trim(mrn) <> '' THEN 1 ELSE 0 END) +
  (CASE WHEN medicare_valid = 1 THEN 1 ELSE 0 END)
)`;

/** Same retention rule evaluated in JS over one transformed/stored row. */
export function isRetainedMedicareRow(row: Partial<MedicareIndexRow> | null | undefined): boolean {
  if (!row) return false;
  if (isCompleteMedicareRow(row)) return true;
  return Boolean(
    String(row.medicare_number ?? '').trim() &&
      String(row.expiry_tokens ?? '').trim() &&
      hasMedicareNameClue(row),
  );
}

/** True when a row is listed on the tab: any retained complete or partial profile. */
export function isListedMedicareRow(row: Partial<MedicareIndexRow> | null | undefined, _today = new Date()): boolean {
  return isRetainedMedicareRow(row);
}

/** Same strict-first Afterpay eligibility rule evaluated in JS over one stored row. */
export function isAfterpayEligibleMedicareRow(
  row: Partial<MedicareIndexRow> | null | undefined,
  today = new Date(),
): boolean {
  if (!isCompleteMedicareRow(row)) return false;
  const validValue = row?.medicare_valid;
  const checksumVerified =
    validValue !== null &&
    validValue !== undefined &&
    String(validValue).trim() !== '' &&
    Number(validValue) === 1;
  if (!checksumVerified) return false;
  const expiry = String(row?.expiry_best_date ?? '').trim();
  return Boolean(advanceExpiredExpiry(expiry, today));
}

/** SQL predicate: this medicare_patients row is marked used for Afterpay — by
 * patient_id or by the same non-empty Medicare number (duplicate rows must not
 * let a used Medicare number be picked again).
 */
export const AFTERPAY_USED_EXISTS_SQL =
  "EXISTS (SELECT 1 FROM medicare_afterpay_use u WHERE u.patient_id = medicare_patients.patient_id OR (u.medicare_number <> '' AND u.medicare_number = medicare_patients.medicare_number))";

/**
 * Retained unused rows: the remaining Afterpay display count. Marks hide rows by
 * patient id or matching Medicare number, matching the default list filter.
 */
export const MEDICARE_AFTERPAY_REMAINING_ROW_SQL =
  `(${MEDICARE_RETAINED_ROW_SQL} AND NOT ${AFTERPAY_USED_EXISTS_SQL})`;

/**
 * Deterministic quality/completeness order for strict-first generator picks and
 * fallthrough: tier, richness, soonest effective expiry, patient id.
 */
const MEDICARE_PROFILE_QUALITY_ORDER_SQL =
  `${MEDICARE_PROFILE_TIER_SQL} ASC, ${MEDICARE_PROFILE_RICHNESS_SQL} DESC, (${MEDICARE_EFFECTIVE_EXPIRY_SQL} = '') ASC, ${MEDICARE_EFFECTIVE_EXPIRY_SQL} ASC, patient_id ASC`;

interface AfterpayCounts {
  used: number;
  available: number;
  eligible: number;
}

function getAfterpayCounts(db: DatabaseType): AfterpayCounts {
  const one = (sql: string): number => {
    const row = db.prepare(sql).get() as { n: number } | undefined;
    return row ? row.n : 0;
  };
  return {
    used: one('SELECT COUNT(*) AS n FROM medicare_afterpay_use'),
    available: one(
      `SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_AFTERPAY_REMAINING_ROW_SQL}`,
    ),
    eligible: one(
      `SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_AFTERPAY_ELIGIBLE_ROW_SQL} AND NOT ${AFTERPAY_USED_EXISTS_SQL}`,
    ),
  };
}

/** Select list adding the correlated Afterpay used_at timestamp to patient rows. */
const PATIENT_SELECT_WITH_AFTERPAY =
  'SELECT *, (SELECT u.used_at FROM medicare_afterpay_use u WHERE u.patient_id = medicare_patients.patient_id OR (u.medicare_number <> \'\' AND u.medicare_number = medicare_patients.medicare_number) ORDER BY u.used_at ASC LIMIT 1) AS afterpay_used_at FROM medicare_patients';

function indexPath(): string {
  return resolve(process.env.MEDICARE_INDEX_PATH || DEFAULT_INDEX_PATH);
}

function asInt(value: string | number | undefined | null, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Digits-only, lowercased haystack for one patient. */
function searchBlob(r: MedicareIndexRow): string {
  return [
    r.patient_id,
    r.full_name,
    r.name_display,
    r.title,
    r.surname,
    r.given_name,
    r.middle_names,
    r.dob_iso,
    r.sex,
    r.medicare_number,
    r.mrn,
    r.phone,
    r.email,
    r.address_full,
    r.suburb,
    r.state,
    r.postcode,
    r.referrer,
    r.diagnoses,
    r.expiry_best_date,
    r.expiry_tokens,
    r.source_files,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function splitSources(raw: string): string[] {
  return raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Import the JSON index into SQLite. No-ops when the file is missing and when
 * the stored fingerprint already matches, so calling this on every boot is safe.
 */
export function syncMedicareIndex(db: DatabaseType): { loaded: boolean; rows: number; reason: string } {
  const path = indexPath();

  if (!existsSync(path)) {
    return { loaded: false, rows: 0, reason: `index not found at ${path}` };
  }

  const raw = readFileSync(path, 'utf8');
  // Hash the source AND the rule version, so a logic change forces a re-import even when
  // the JSON is unchanged.
  const fingerprint = createHash('sha256').update(`rule-v${MEDICARE_IMPORT_RULE_VERSION}\n`).update(raw).digest('hex');

  const current = db.prepare('SELECT fingerprint, row_count FROM medicare_index_meta WHERE id = 1').get() as
    { fingerprint: string; row_count: number } | undefined;

  if (current && current.fingerprint === fingerprint) {
    const actual = db.prepare('SELECT COUNT(*) AS n FROM medicare_patients').get() as { n: number };
    if (actual.n !== current.row_count) {
      db.prepare('UPDATE medicare_index_meta SET row_count = ? WHERE id = 1').run(actual.n);
    }
    return { loaded: true, rows: actual.n, reason: 'unchanged' };
  }

  let parsed: MedicareIndexRow[];
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error('index JSON is not an array');
    parsed = data;
  } catch (err) {
    // A malformed index must not take the whole server down at boot.
    return { loaded: false, rows: 0, reason: `index parse failed: ${(err as Error).message}` };
  }

  const insertPatient = db.prepare(`
    INSERT INTO medicare_patients (
      patient_id, full_name, name_display, name_status, name_flags, title,
      surname, given_name, middle_names, dob_iso, sex, medicare_number,
      medicare_valid, medicare_len, medicare_flags, mrn, phone, email,
      address_full, suburb, state, postcode, referrer, tests, diagnoses,
      expiry_tokens, expiry_best_word, expiry_best_date, expiry_best_raw,
      expiry_best_precision, has_expiry, record_count, confidence_best,
      doc_dates_range, source_files, needs_review, name_suspect, completeness, search_blob
    ) VALUES (
      @patient_id, @full_name, @name_display, @name_status, @name_flags, @title,
      @surname, @given_name, @middle_names, @dob_iso, @sex, @medicare_number,
      @medicare_valid, @medicare_len, @medicare_flags, @mrn, @phone, @email,
      @address_full, @suburb, @state, @postcode, @referrer, @tests, @diagnoses,
      @expiry_tokens, @expiry_best_word, @expiry_best_date, @expiry_best_raw,
      @expiry_best_precision, @has_expiry, @record_count, @confidence_best,
      @doc_dates_range, @source_files, @needs_review, @name_suspect, @completeness, @search_blob
    )
  `);
  const insertSource = db.prepare(
    'INSERT OR IGNORE INTO medicare_patient_sources (patient_id, source_file) VALUES (?, ?)',
  );
  let kept = 0;

  const run = db.transaction((rows: MedicareIndexRow[]) => {
    db.exec('DELETE FROM medicare_patient_sources; DELETE FROM medicare_patients;');
    for (const r of rows) {
      if (!r || !r.patient_id) continue;
      const medicareValid =
        r.medicare_valid === '' || r.medicare_valid === undefined || r.medicare_valid === null
          ? null
          : asInt(r.medicare_valid, 0);
      // OWNER RULE: only an MM/YY or MM/YYYY expiry inside 09/2026..09/2031 is real.
      // Anything else is incorrect and irrelevant, so it is cleared here -- once, at the
      // boundary -- and every reader downstream sees only values that passed. `has_expiry`
      // follows the stored value so a cleared row is consistently "no expiry", never
      // "has an expiry we chose not to show".
      const rawExpiry = r.expiry_best_date ?? '';
      const canonical = canonicalExpiry(rawExpiry);
      // Standard green Medicare cards are valid for five years: an in-window
      // expiry whose month has passed is stored rolled forward in five-year
      // steps until it lands in the current or a future month.
      const storedExpiry = advanceExpiredExpiry(canonical);
      const hasExpiry = storedExpiry ? 1 : 0;
      // OWNER FIX: the upstream `full_name` often concatenated form labels ("Title Mr
      // First Name Joel", "Mother Parent DOB", "Pauline PATIENT Winstanley"), and the
      // upstream `name_status = 'ok'` was unreliable. Clean the name here; a real full
      // name becomes the cleaned complete profile. Invalid/partial cleaned names keep
      // their raw trimmed extraction (still non-'ok') so useful partial profiles remain
      // visible/searchable without weakening completeness or Afterpay eligibility.
      const cleanedName = cleanMedicareName(r.full_name, r.title, r.name_status);
      const rawFullName = String(r.full_name ?? '').trim();
      const rawNameDisplay = String(r.name_display ?? '').trim();
      const cleanFullName = cleanedName.valid ? cleanedName.displayName : rawFullName;
      const cleanNameDisplay = cleanedName.valid
        ? cleanedName.displayName
        : rawNameDisplay || rawFullName;
      const cleanTitle = cleanedName.valid ? cleanedName.title : String(r.title ?? '').trim();
      const cleanSurname = cleanedName.valid ? cleanedName.surname : String(r.surname ?? '').trim();
      const cleanGiven = cleanedName.valid ? cleanedName.givenName : String(r.given_name ?? '').trim();
      const cleanMiddle = cleanedName.valid
        ? cleanedName.middleNames
        : String(r.middle_names ?? '').trim();
      const cleanAddress = cleanMedicareAddress(r.address_full);
      const parsedLocation = parseMedicareAddressLocation(cleanAddress);
      const cleanSuburb = String(r.suburb ?? '').trim() || parsedLocation.suburb || '';
      const cleanState = String(r.state ?? '').trim() || parsedLocation.state || '';
      const cleanPostcode = String(r.postcode ?? '').trim() || parsedLocation.postcode || '';
      const cleanReferrer = cleanMedicareFreeText(r.referrer);
      const cleanTests = cleanMedicareFreeText(r.tests);
      const cleanDiagnoses = cleanMedicareFreeText(r.diagnoses);
      const searchRow = {
        ...r,
        full_name: cleanFullName,
        name_display: cleanNameDisplay,
        name_status: cleanedName.status,
        title: cleanTitle,
        surname: cleanSurname,
        given_name: cleanGiven,
        middle_names: cleanMiddle,
        address_full: cleanAddress,
        suburb: cleanSuburb,
        state: cleanState,
        postcode: cleanPostcode,
        referrer: cleanReferrer,
        tests: cleanTests,
        diagnoses: cleanDiagnoses,
        expiry_best_date: storedExpiry,
      };
      const record = {
        patient_id: r.patient_id,
        full_name: cleanFullName,
        name_display: cleanNameDisplay,
        name_status: cleanedName.status,
        name_flags: r.name_flags ?? '',
        title: cleanTitle,
        surname: cleanSurname,
        given_name: cleanGiven,
        middle_names: cleanMiddle,
        dob_iso: r.dob_iso ?? '',
        sex: r.sex ?? '',
        medicare_number: r.medicare_number ?? '',
        medicare_valid: medicareValid,
        medicare_len: asInt(r.medicare_len, 0),
        medicare_flags: r.medicare_flags ?? '',
        mrn: r.mrn ?? '',
        phone: r.phone ?? '',
        email: r.email ?? '',
        address_full: cleanAddress,
        suburb: cleanSuburb,
        state: cleanState,
        postcode: cleanPostcode,
        referrer: cleanReferrer,
        tests: cleanTests,
        diagnoses: cleanDiagnoses,
        expiry_tokens: r.expiry_tokens ?? '',
        expiry_best_word: r.expiry_best_word ?? '',
        expiry_best_date: storedExpiry,
        expiry_best_raw: r.expiry_best_raw ?? '',
        expiry_best_precision: r.expiry_best_precision ?? '',
        has_expiry: hasExpiry,
        record_count: asInt(r.record_count, 0),
        confidence_best: r.confidence_best ?? '',
        doc_dates_range: r.doc_dates_range ?? '',
        source_files: r.source_files ?? '',
        needs_review: asInt(r.needs_review, 0),
        name_suspect: cleanedName.valid ? 0 : asInt(r.name_suspect, 0),
        completeness: asInt(r.completeness, 0),
        // Index the canonical (rule-checked) expiry and the stored name fields. Raw
        // partial names remain searchable; rejected expiry values are never indexed.
        search_blob: searchBlob(searchRow),
      };
      // Non-retained (strictly empty/unusable) rows are skipped. Retained partial and
      // expired rows are kept; expiration only affects ordering and Afterpay eligibility.
      if (!isRetainedMedicareRow(record)) continue;
      kept += 1;
      insertPatient.run(record);
      for (const src of splitSources(r.source_files ?? '')) {
        insertSource.run(r.patient_id, src);
      }
    }
    db.prepare(
      `INSERT INTO medicare_index_meta (id, fingerprint, row_count, loaded_at)
       VALUES (1, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         row_count   = excluded.row_count,
         loaded_at   = excluded.loaded_at`,
    ).run(fingerprint, kept);
  });

  run(parsed);
  return { loaded: true, rows: kept, reason: 'imported' };
}

function countBy(db: DatabaseType, column: string): Record<string, number> {
  if (!SORTABLE.has(column) && !['has_expiry', 'name_status'].includes(column)) return {};
  const rows = db
    .prepare(
      `SELECT CASE WHEN ${column} = '' THEN '(blank)' ELSE ${column} END AS key, COUNT(*) AS n
       FROM medicare_patients GROUP BY key ORDER BY n DESC`,
    )
    .all() as Array<{ key: string; n: number }>;
  const out: Record<string, number> = {};
  for (const r of rows) out[r.key] = r.n;
  return out;
}

/**
 * Tally the raw expiry values in the source JSON against the owner's rule.
 *
 * Read from the file rather than the database, because the database already has the
 * rejected values cleared -- counting there would report them as merely absent and the
 * summary would understate how many detections the rule threw out.
 *
 * Cached on the file's mtime + size. The dashboard polls the summary, and re-parsing 3.3 MB
 * of JSON on every poll was pure waste; the census only changes when the file does.
 */
let censusCache: { key: string; census: ExpiryCensus } | null = null;

function readExpiryCensus(): ExpiryCensus {
  const empty: ExpiryCensus = {
    valid: 0,
    absent: 0,
    malformed: 0,
    beforeWindow: 0,
    afterWindow: 0,
    rejected: 0,
  };
  const path = indexPath();
  if (!existsSync(path)) return empty;
  try {
    const stat = statSync(path);
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (censusCache && censusCache.key === key) return censusCache.census;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return empty;
    const census = censusExpiries((parsed as MedicareIndexRow[]).map((r) => r?.expiry_best_date ?? ''));
    censusCache = { key, census };
    return census;
  } catch {
    return empty;
  }
}

/** Corpus-wide counts for the dashboard header. */
export function getMedicareSummary(db: DatabaseType): MedicareSummary {
  const meta = db.prepare('SELECT loaded_at, row_count FROM medicare_index_meta WHERE id = 1').get() as
    { loaded_at: string; row_count: number } | undefined;

  const one = (sql: string, params: unknown[] = []): number => {
    const row = db.prepare(sql).get(...params) as { n: number } | undefined;
    return row ? row.n : 0;
  };

  // The owner's rule is defined at MONTH granularity, and the store pins the day to 01.
  // Counting days from that synthetic 1st would report a card expiring "09/2026" as
  // expired 23 days ago on the 24th, when September has not ended. So the relative
  // measures are computed in whole months, in JS, over the already-canonical values.
  const expiryRows = db
    .prepare("SELECT expiry_best_date FROM medicare_patients WHERE expiry_best_date <> ''")
    .all() as Array<{ expiry_best_date: string }>;
  const today = new Date();
  // Relative measures use the effective (five-year rolled-forward) expiry, so a
  // renewed card is never reported as expired after its old printed month passes.
  let expired = 0;
  let expiringSoon = 0;
  for (const row of expiryRows) {
    const months = monthsUntilEffectiveExpiry(row.expiry_best_date, today);
    if (months === null) continue;
    if (months < 0) expired += 1;
    else if (months <= 3) expiringSoon += 1;
  }
  // Complete-row expiry counts, at the same month granularity.
  const completeExpiryRows = db
    .prepare(
      `SELECT expiry_best_date FROM medicare_patients
       WHERE ${MEDICARE_COMPLETE_ROW_SQL} AND expiry_best_date <> ''`,
    )
    .all() as Array<{ expiry_best_date: string }>;
  let completeExpired = 0;
  let completeExpiringSoon = 0;
  for (const row of completeExpiryRows) {
    const months = monthsUntilEffectiveExpiry(row.expiry_best_date, today);
    if (months === null) continue;
    if (months < 0) completeExpired += 1;
    else if (months <= 3) completeExpiringSoon += 1;
  }
  const completePatients = one(`SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_COMPLETE_ROW_SQL}`);
  const completeWithExpiry = one(
    `SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_COMPLETE_ROW_SQL} AND has_expiry = 1`,
  );
  const completeVerified = one(
    `SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_COMPLETE_ROW_SQL} AND medicare_valid = 1`,
  );
  const patientsTotal = one('SELECT COUNT(*) AS n FROM medicare_patients');
  const retainedPatients = one(
    `SELECT COUNT(*) AS n FROM medicare_patients WHERE ${MEDICARE_RETAINED_ROW_SQL}`,
  );
  const partialPatients = Math.max(0, retainedPatients - completePatients);
  const afterpayCounts = getAfterpayCounts(db);

  // Judge the RAW source values so the counters explain what the rule removed, rather
  // than counting the already-cleared stored values (which would read as simply absent).
  const expiryCensus = readExpiryCensus();
  const sourcePath = indexPath();
  let sourceBytes: number | null = null;
  let sourceModifiedAt: string | null = null;
  let sourceExists = false;
  try {
    const stat = statSync(sourcePath);
    sourceExists = stat.isFile();
    sourceBytes = stat.size;
    sourceModifiedAt = new Date(stat.mtimeMs).toISOString();
  } catch {
    // Missing/unreadable source is represented in the summary rather than
    // making the status endpoint fail or pretending the index is empty.
  }

  return {
    loaded: Boolean(meta),
    loadedAt: meta?.loaded_at ?? null,
    sourcePath,
    sourceExists,
    sourceBytes,
    sourceModifiedAt,
    patients: patientsTotal,
    retainedPatients,
    completePatients,
    completeWithExpiry,
    completeWithoutExpiry: Math.max(0, completePatients - completeWithExpiry),
    completeVerified,
    completeExpiringSoon,
    completeExpired,
    partialPatients,
    excludedIncomplete: Math.max(0, patientsTotal - retainedPatients),
    withMedicare: one("SELECT COUNT(*) AS n FROM medicare_patients WHERE medicare_number <> ''"),
    medicareVerified: one('SELECT COUNT(*) AS n FROM medicare_patients WHERE medicare_valid = 1'),
    medicareFailed: one('SELECT COUNT(*) AS n FROM medicare_patients WHERE medicare_valid = 0'),
    medicareUnverifiable: one(
      "SELECT COUNT(*) AS n FROM medicare_patients WHERE medicare_number <> '' AND medicare_valid IS NULL",
    ),
    withoutMedicare: one("SELECT COUNT(*) AS n FROM medicare_patients WHERE medicare_number = ''"),
    withExpiry: one('SELECT COUNT(*) AS n FROM medicare_patients WHERE has_expiry = 1'),
    expiringSoon,
    expired,
    expiryCensus,
    needsReview: one('SELECT COUNT(*) AS n FROM medicare_patients WHERE needs_review = 1'),
    nameStatus: countBy(db, 'name_status'),
    sexBreakdown: countBy(db, 'sex'),
    stateBreakdown: countBy(db, 'state'),
    recordTotal: one('SELECT COALESCE(SUM(record_count), 0) AS n FROM medicare_patients'),
    distinctMedicareNumbers: one(
      "SELECT COUNT(DISTINCT medicare_number) AS n FROM medicare_patients WHERE medicare_number <> ''",
    ),
    afterpayUsed: afterpayCounts.used,
    afterpayAvailable: afterpayCounts.available,
    afterpayEligible: afterpayCounts.eligible,
  };
}

/** Build the WHERE clause shared by the list and CSV export. */
function buildFilters(q: MedicareQuery): { sql: string; params: unknown[] } {
  // The tab lists every retained profile (complete + useful partial, including expired
  // and no-DOB/no-expiry rows). Used records are hidden from the default population and
  // can only be requested explicitly with afterpay_state=used.
  const clauses: string[] = [MEDICARE_RETAINED_ROW_SQL];
  const params: unknown[] = [];

  const search = (q.q || '').trim().toLowerCase();
  if (search) {
    // Every whitespace-separated term must appear somewhere in the row.
    for (const term of search.split(/\s+/).slice(0, 6)) {
      clauses.push('search_blob LIKE ?');
      params.push(`%${term}%`);
    }
  }

  switch (q.medicareState) {
    case 'verified':
      clauses.push('medicare_valid = 1');
      break;
    case 'failed':
      clauses.push('medicare_valid = 0');
      break;
    case 'unverifiable':
      clauses.push("medicare_number <> '' AND medicare_valid IS NULL");
      break;
    case 'absent':
      clauses.push("medicare_number = ''");
      break;
    default:
      break;
  }

  if (q.nameStatus && q.nameStatus !== 'all') {
    clauses.push('name_status = ?');
    params.push(q.nameStatus);
  }

  if (q.sex) {
    clauses.push('sex = ?');
    params.push(q.sex);
  }
  if (q.state) {
    clauses.push('state = ?');
    params.push(q.state);
  }

  switch (q.expiryState) {
    case 'with':
      // Accepted expiry whose effective (rolled-forward) month is current or later.
      clauses.push(
        `has_expiry = 1 AND expiry_best_date <> '' AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} >= ${MEDICARE_EXPIRY_MONTH_START_SQL}`,
      );
      break;
    case 'without':
      // Retained profiles without an accepted canonical expiry (raw tokens may exist).
      clauses.push("expiry_best_date = ''");
      break;
    case 'expired':
      clauses.push(
        `expiry_best_date <> '' AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} < ${MEDICARE_EXPIRY_MONTH_START_SQL}`,
      );
      break;
    case 'expiring_soon':
      // Current month plus the next three, inclusive; effective expiry is unexpired.
      clauses.push(
        `expiry_best_date <> '' AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} >= ${MEDICARE_EXPIRY_MONTH_START_SQL} ` +
          `AND ${MEDICARE_EFFECTIVE_EXPIRY_SQL} < date('now', 'localtime', 'start of month', '+4 months')`,
      );
      break;
    default:
      break;
  }

  if (q.needsReview === 'only') {
    clauses.push('needs_review = 1');
  } else if (q.needsReview === 'clean') {
    clauses.push('needs_review = 0');
  }

  if (q.afterpayState === 'used') {
    clauses.push(AFTERPAY_USED_EXISTS_SQL);
  } else {
    // Default and 'unused' both hide marked records: a requested/generated ID is
    // marked used and disappears from the remaining pool immediately.
    clauses.push(`NOT ${AFTERPAY_USED_EXISTS_SQL}`);
  }

  return { sql: `WHERE ${clauses.join(' AND ')}`, params };
}

/** Richest-first ordering shared by the list and CSV: complete profiles before partial,
 *  unexpired before expired, no-expiry profiles last; the caller's chosen sort applies
 *  inside each tier, with profile richness and patient_id as tiebreakers. */
function medicareOrderBy(sort: string, dir: 'asc' | 'desc'): string {
  return `ORDER BY ${MEDICARE_PROFILE_TIER_SQL} ASC, (${sort} = '') ASC, ${sort} ${dir.toUpperCase()}, ${MEDICARE_PROFILE_RICHNESS_SQL} DESC, patient_id ASC`;
}

function sourcesForPatient(db: DatabaseType, patientId: string, fallback: string | undefined): string[] {
  const sources = (
    db
      .prepare('SELECT source_file FROM medicare_patient_sources WHERE patient_id = ? ORDER BY source_file')
      .all(patientId) as Array<{ source_file: string }>
  ).map((r) => r.source_file);
  return sources.length ? sources : splitSources(fallback ?? '');
}

function toMedicarePatient(db: DatabaseType, row: MedicareIndexRow, loadSources = false): MedicarePatient {
  const usedAt = row.afterpay_used_at ?? null;
  const expiry = String(row.expiry_best_date ?? '').trim();
  return {
    ...row,
    medicare_valid: row.medicare_valid === null || row.medicare_valid === undefined ? '' : row.medicare_valid,
    has_expiry: asInt(row.has_expiry, 0),
    needs_review: asInt(row.needs_review, 0),
    name_suspect: asInt(row.name_suspect, 0),
    record_count: asInt(row.record_count, 0),
    completeness: asInt(row.completeness, 0),
    medicare_len: asInt(row.medicare_len, 0),
    expiry_featured: isCompleteMedicareRow(row) && Boolean(advanceExpiredExpiry(expiry)),
    afterpay_used: Boolean(usedAt),
    afterpay_used_at: usedAt,
    sources: loadSources
      ? sourcesForPatient(db, row.patient_id, row.source_files)
      : splitSources(row.source_files ?? ''),
  };
}

/** Paginated, filtered, sorted slice of the retained index (unused rows by default). */
export function queryMedicarePatients(db: DatabaseType, q: MedicareQuery = {}): MedicareQueryResult {
  const sort = q.sort && SORTABLE.has(q.sort) ? q.sort : 'expiry_best_date';
  const dir = q.dir === 'desc' ? 'desc' : 'asc';
  const limit = Math.min(Math.max(asInt(q.limit, 50), 1), MAX_LIMIT);
  const offset = Math.max(asInt(q.offset, 0), 0);
  const { sql, params } = buildFilters(q);

  const totalRow = db.prepare(`SELECT COUNT(*) AS n FROM medicare_patients ${sql}`).get(...params) as { n: number };

  // RICHEST FIRST: complete profiles lead, expired complete profiles follow unexpired,
  // then partial profiles (unexpired, expired, no canonical expiry); the chosen sort
  // (default expiry date, soonest first) orders within each tier with blanks last.
  const rows = db
    .prepare(
      `${PATIENT_SELECT_WITH_AFTERPAY} ${sql}
       ${medicareOrderBy(sort, dir)}
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as MedicareIndexRow[];

  return {
    rows: rows.map((r) => toMedicarePatient(db, r)),
    total: totalRow.n,
    limit,
    offset,
    sort,
    dir,
  };
}

/** Every matching retained row (no pagination) for CSV export. */
export function allMedicarePatients(db: DatabaseType, q: MedicareQuery = {}): MedicarePatient[] {
  const sort = q.sort && SORTABLE.has(q.sort) ? q.sort : 'expiry_best_date';
  const dir = q.dir === 'desc' ? 'desc' : 'asc';
  const { sql, params } = buildFilters(q);
  const rows = db
    .prepare(
      `${PATIENT_SELECT_WITH_AFTERPAY} ${sql}
       ${medicareOrderBy(sort, dir)}
       LIMIT ${MAX_LIMIT * 40}`,
    )
    .all(...params) as MedicareIndexRow[];
  return rows.map((r) => toMedicarePatient(db, r));
}

/** One retained patient (complete or useful partial) plus source files.
 *  Strictly empty/unusable rows are removed at import and are not exposed by id. */
export function getMedicarePatient(db: DatabaseType, patientId: string): MedicarePatient | null {
  const row = db
    .prepare(`${PATIENT_SELECT_WITH_AFTERPAY} WHERE medicare_patients.patient_id = ? AND ${MEDICARE_RETAINED_ROW_SQL}`)
    .get(patientId) as MedicareIndexRow | undefined;
  if (!row || !isRetainedMedicareRow(row)) return null;
  return toMedicarePatient(db, row, true);
}

/**
 * Internal picker for the Afterpay generator: strict-first fallthrough.
 *
 * Complete, checksum-verified rows with a valid effective expiry are emitted first
 * in quality/completeness order (richest tier, field richness, soonest effective
 * expiry, patient id). Once none remain, the picker continues through the remaining
 * retained unused profiles in the same quality order, so the generator always
 * consumes the displayed remaining count. With `unusedForAfterpay`, records already
 * marked used are excluded (by patient id or matching Medicare number).
 */
function pickNextValidMedicarePatient(
  db: DatabaseType,
  opts: { unusedForAfterpay?: boolean } = {},
): MedicarePatient | null {
  const afterpayClause = opts.unusedForAfterpay ? ` AND NOT ${AFTERPAY_USED_EXISTS_SQL}` : '';
  const row = db
    .prepare(
      `${PATIENT_SELECT_WITH_AFTERPAY}
       WHERE ${MEDICARE_RETAINED_ROW_SQL}${afterpayClause}
       ORDER BY (CASE WHEN ${MEDICARE_AFTERPAY_ELIGIBLE_ROW_SQL} THEN 0 ELSE 1 END) ASC,
                ${MEDICARE_PROFILE_QUALITY_ORDER_SQL}
       LIMIT 1`,
    )
    .get() as MedicareIndexRow | undefined;
  if (!row || !isRetainedMedicareRow(row)) return null;
  return toMedicarePatient(db, row, true);
}

/** Deterministic strict-first, quality-ordered pick from the retained Afterpay pool. */
export function getNextValidMedicarePatient(
  db: DatabaseType,
  opts: { unusedForAfterpay?: boolean } = {},
): MedicarePatient | null {
  return pickNextValidMedicarePatient(db, opts);
}

/** Backwards-compatible alias for the former random-valid picker name. */
export const getRandomValidMedicarePatient = getNextValidMedicarePatient;

function toAfterpayRecord(row: {
  patient_id: string;
  medicare_number: string;
  full_name: string;
  dob_iso: string;
  expiry_best_date: string;
  address_full: string;
  suburb: string;
  state: string;
  postcode: string;
  used_at: string;
}): MedicareAfterpayRecord {
  return {
    patient_id: row.patient_id,
    medicare_number: row.medicare_number ?? '',
    full_name: row.full_name ?? '',
    dob_iso: row.dob_iso ?? '',
    expiry_best_date: row.expiry_best_date ?? '',
    expiry_display: displayEffectiveExpiry(row.expiry_best_date ?? ''),
    address_full: row.address_full ?? '',
    suburb: row.suburb ?? '',
    state: row.state ?? '',
    postcode: row.postcode ?? '',
    used_at: row.used_at,
  };
}

/** All Afterpay Use records, newest first, plus used/available counts. */
export function getMedicareAfterpayState(db: DatabaseType, limit = 500): MedicareAfterpayState {
  const rows = db
    .prepare('SELECT * FROM medicare_afterpay_use ORDER BY used_at DESC, patient_id ASC LIMIT ?')
    .all(Math.min(Math.max(asInt(limit, 500), 1), 2000)) as Array<Parameters<typeof toAfterpayRecord>[0]>;
  const counts = getAfterpayCounts(db);
  return {
    used: counts.used,
    available: counts.available,
    eligible: counts.eligible,
    records: rows.map(toAfterpayRecord),
  };
}

/**
 * Mark one retained Medicare patient. Because the generator falls through from
 * strict-eligible rows to the rest of the retained pool, any retained row is
 * markable (strict rows are simply emitted first). Idempotent: if the patient (or
 * the same Medicare number) is already marked, the existing record is returned with
 * `alreadyUsed: true`. Returns null when the record is not retained/exists.
 */
export function markMedicareAfterpayUsed(
  db: DatabaseType,
  patientId: string,
): { record: MedicareAfterpayRecord; alreadyUsed: boolean } | null {
  const row = db
    .prepare(`${PATIENT_SELECT_WITH_AFTERPAY} WHERE medicare_patients.patient_id = ?`)
    .get(patientId) as MedicareIndexRow | undefined;
  if (!row || !isRetainedMedicareRow(row)) return null;
  const medicareNumber = String(row.medicare_number ?? '').trim();
  const existing = db
    .prepare(
      `SELECT * FROM medicare_afterpay_use
       WHERE patient_id = ? OR (? <> '' AND medicare_number = ?)
       ORDER BY used_at ASC LIMIT 1`,
    )
    .get(patientId, medicareNumber, medicareNumber) as Parameters<typeof toAfterpayRecord>[0] | undefined;
  if (existing) {
    return { record: toAfterpayRecord(existing), alreadyUsed: true };
  }
  const usedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO medicare_afterpay_use
      (patient_id, medicare_number, full_name, dob_iso, expiry_best_date, address_full, suburb, state, postcode, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.patient_id,
    medicareNumber,
    String(row.full_name ?? '').trim(),
    String(row.dob_iso ?? '').trim(),
    String(row.expiry_best_date ?? '').trim(),
    String(row.address_full ?? '').trim(),
    String(row.suburb ?? '').trim(),
    String(row.state ?? '').trim(),
    String(row.postcode ?? '').trim(),
    usedAt,
  );
  const saved = db
    .prepare('SELECT * FROM medicare_afterpay_use WHERE patient_id = ?')
    .get(row.patient_id) as Parameters<typeof toAfterpayRecord>[0];
  return { record: toAfterpayRecord(saved), alreadyUsed: false };
}

/** Remove an Afterpay Use mark (undo). Returns true when a row was removed. */
export function unmarkMedicareAfterpayUsed(db: DatabaseType, patientId: string): boolean {
  const result = db.prepare('DELETE FROM medicare_afterpay_use WHERE patient_id = ?').run(patientId);
  return result.changes > 0;
}

export interface MedicareAfterpayRequestResult {
  patient: MedicarePatient;
  record: MedicareAfterpayRecord;
  used: number;
  available: number;
  eligible: number;
}

/**
 * One-click "Request Afterpay ID" generator action, in a single transaction:
 * pick the next unused retained record (strict-eligible rows first, then the rest
 * of the retained pool in quality/completeness order) and mark it used for Afterpay
 * immediately. Returns the generated patient details plus the refreshed counts;
 * null when no retained unused profile remains.
 */
export function requestMedicareAfterpayId(db: DatabaseType): MedicareAfterpayRequestResult | null {
  const run = db.transaction((): MedicareAfterpayRequestResult | null => {
    const patient = pickNextValidMedicarePatient(db, { unusedForAfterpay: true });
    if (!patient) return null;
    const marked = markMedicareAfterpayUsed(db, patient.patient_id);
    if (!marked) return null;
    const counts = getAfterpayCounts(db);
    return {
      patient: { ...patient, afterpay_used: true, afterpay_used_at: marked.record.used_at },
      record: marked.record,
      used: counts.used,
      available: counts.available,
      eligible: counts.eligible,
    };
  });
  return run();
}

export const MEDICARE_SORTABLE_COLUMNS = Array.from(SORTABLE);
export { indexPath as medicareIndexPath };
