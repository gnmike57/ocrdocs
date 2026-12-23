import express from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import fs from 'fs';
import { mkdir, readFile, rename, unlink } from 'fs/promises';
import { PDFParse } from 'pdf-parse';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { loadAndValidateEnv, EnvValidationError, type LoadedEnvConfig } from './server/config/env';
import { createShutdownManager, formatListenError, listenAsync } from './server/lifecycle/shutdown';

dotenv.config();

const app = express();

app.use(express.json({ limit: '10mb' }));

import { extractBankFieldsFromText } from './src/utils/ocrMatcherEngine';
import { mergeVlmFields, parseDocumentType, parseReview, parseVlmFields } from './server/services/vlmFieldMerge';
import { ServiceAvailabilityResponse, ExtractionResult } from './src/types';
import { initDb, closeDb } from './server/db/database';
import { createDocumentRepo } from './server/db/repositories/documentRepo';
import { createJobRepo } from './server/db/repositories/jobRepo';
import { createExtractionRepo } from './server/db/repositories/extractionRepo';
import type { ExtractedField, ValidationStatus } from './server/db/contracts';
import { upload, bulkUpload, skippedUploads } from './server/middleware/upload';
import { createIdentityService } from './server/services/identityService';
import { createIdentifierBboxService } from './server/services/identifierBboxService';
import { createHeadshotService } from './server/services/headshotService';
import { createRearLicenceService } from './server/services/rearLicenceService';
import { createIdentityReviewService } from './server/services/identityReviewService';
import { createImportService, type PreparseShell, type UploadedFile } from './server/services/importService';
import { spawn } from 'node:child_process';
import {
  createOcrFallbackDirector,
  directorConfigFromEnv,
  type DirectorAction,
  type DirectorState,
} from './server/services/ocrFallbackDirector';
import {
  syncMedicareIndex,
  getMedicareSummary,
  queryMedicarePatients,
  allMedicarePatients,
  getMedicarePatient,
  getNextValidMedicarePatient,
  getMedicareAfterpayState,
  markMedicareAfterpayUsed,
  unmarkMedicareAfterpayUsed,
  requestMedicareAfterpayId,
  medicareIndexPath,
  MEDICARE_SORTABLE_COLUMNS,
  type MedicareQuery,
} from './server/services/medicareService';
// The owner's expiry rule, shared with the browser component so the export and the page
// can never disagree about which expiry is real.
import { displayEffectiveExpiry } from './src/utils/medicareExpiry';

const db = initDb();

// The Medicare index is a separate corpus from uploaded documents: it is the
// full archive PHI extraction (see _medica_scan_report/PHI). Import it on boot
// so the tab is queryable server-side; a no-op when the JSON is unchanged.
const medicareSync = syncMedicareIndex(db);
console.log(`[Medicare] index ${medicareSync.reason}: ${medicareSync.rows} patients (${medicareIndexPath()})`);
const documentRepo = createDocumentRepo(db);
const jobRepo = createJobRepo(db);
const extractionRepo = createExtractionRepo(db);
// Head photos live next to the database (data/headshots by default): the same
// identityId hash scheme as identityService, so photos attach to people with
// zero guesswork. Overridable for deployments that keep originals elsewhere.
const HEADSHOTS_ROOT =
  process.env.OCRDOCS_HEADSHOTS_DIR ||
  path.join(path.dirname(path.resolve(process.env.DATABASE_PATH || 'data/app.db')), 'headshots');
const headshotService = createHeadshotService(HEADSHOTS_ROOT);
const REAR_LICENCES_ROOT =
  process.env.OCRDOCS_REAR_LICENCES_DIR ||
  path.join(path.dirname(path.resolve(process.env.DATABASE_PATH || 'data/app.db')), 'rear_licences');
const rearLicenceService = createRearLicenceService(REAR_LICENCES_ROOT);
// Automatic normalized bboxes of identifier values on their source page images
// (identifier_bboxes table, populated by scripts/auto_identifier_bboxes.py).
const identifierBboxService = createIdentifierBboxService(db);
const identityService = createIdentityService(documentRepo, extractionRepo, headshotService, identifierBboxService);
// Reviewer "done" marks for identities (the search's exclude-done filter):
// a small JSON sidecar next to the database, like the rear-licence root.
const IDENTITY_REVIEW_FILE =
  process.env.OCRDOCS_IDENTITY_REVIEW_FILE ||
  path.join(path.dirname(path.resolve(process.env.DATABASE_PATH || 'data/app.db')), 'identity_review_states.json');
const identityReviewService = createIdentityReviewService(IDENTITY_REVIEW_FILE);
// Small preview images live next to the database too (data/thumbs by default).
// They are produced by the OCR worker -- which already holds the decoded
// pixels -- and posted back with the result, so the server never needs an
// image library of its own. The UI loads a thumbnail per tile and falls back
// to the original file when a document has none (for example documents
// extracted before thumbnails existed).
const THUMBS_ROOT =
  process.env.OCRDOCS_THUMBS_DIR ||
  path.join(path.dirname(path.resolve(process.env.DATABASE_PATH || 'data/app.db')), 'thumbs');
const MAX_THUMBNAIL_BYTES = 512 * 1024;
const THUMB_MIME: Record<string, string> = { webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png' };

/** Existing thumbnail for a document, or null when the worker never sent one. */
function thumbnailPathFor(documentId: string): string | null {
  for (const ext of ['webp', 'jpg', 'png']) {
    const candidate = path.join(THUMBS_ROOT, `${documentId}.${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Persist a worker-supplied preview image. Accepts a bare base64 payload or a
 * data URI; anything malformed, empty or larger than MAX_THUMBNAIL_BYTES is
 * dropped with a warning instead of failing the result -- a missing thumbnail
 * only costs the UI its fast path.
 */
function storeThumbnail(documentId: string, thumbnail: unknown): string | null {
  if (typeof thumbnail !== 'string' || thumbnail.length === 0) return null;
  const match = /^data:image\/(webp|jpeg|jpg|png);base64,([A-Za-z0-9+/=]+)$/.exec(thumbnail.trim());
  const raw = match ? match[2] : thumbnail.trim();
  const ext = match ? (match[1] === 'jpeg' ? 'jpg' : match[1]) : 'webp';
  let bytes: Buffer;
  try {
    bytes = Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  if (bytes.length > MAX_THUMBNAIL_BYTES) {
    console.warn(`[THUMB] ignoring oversized thumbnail (${bytes.length} bytes) for document ${documentId}`);
    return null;
  }
  try {
    mkdirSync(THUMBS_ROOT, { recursive: true });
    const target = path.join(THUMBS_ROOT, `${documentId}.${ext}`);
    writeFileSync(target, bytes);
    return target;
  } catch (err) {
    console.warn(
      `[THUMB] could not store thumbnail for document ${documentId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

// The identity service caches its derived document-grouping snapshot between
// mutations (see server/services/identityService.ts). Any successful mutating
// request -- uploads, worker results, field corrections/approvals -- can change
// what the next read must say, so it bumps the cache version.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) identityService.invalidateGroups();
    });
  }
  next();
});
// Face-match PROPOSALS written by scripts/face_match_proposals.py. They are
// advisory only â€” the identity policy requires a human to confirm every
// assignment â€” so the evidence queue shows them as suggestions, never states.
const FACE_PROPOSALS_FILE = path.join(HEADSHOTS_ROOT, 'face_proposals.jsonl');
let faceProposalCache: {
  mtimeMs: number;
  byRel: Map<
    string,
    {
      suggestedIdentityId: string;
      runnerUpIdentityId: string;
      similarity: number;
      runnerUpSimilarity: number;
      margin: number;
      model: string;
      tier: string;
      meetsThreshold: boolean;
    }
  >;
} | null = null;

function faceProposals(): Map<
  string,
  {
    suggestedIdentityId: string;
    runnerUpIdentityId: string;
    similarity: number;
    runnerUpSimilarity: number;
    margin: number;
    model: string;
    tier: string;
    meetsThreshold: boolean;
  }
> {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(FACE_PROPOSALS_FILE).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (faceProposalCache && faceProposalCache.mtimeMs === mtimeMs) return faceProposalCache.byRel;
  const byRel = new Map<
    string,
    {
      suggestedIdentityId: string;
      runnerUpIdentityId: string;
      similarity: number;
      runnerUpSimilarity: number;
      margin: number;
      model: string;
      tier: string;
      meetsThreshold: boolean;
    }
  >();
  if (mtimeMs >= 0) {
    const text = fs.readFileSync(FACE_PROPOSALS_FILE, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const rel = typeof row.relPath === 'string' ? row.relPath : '';
        if (!rel || typeof row.suggestedIdentityId !== 'string') continue;
        byRel.set(rel, {
          suggestedIdentityId: row.suggestedIdentityId,
          runnerUpIdentityId: typeof row.runnerUpIdentityId === 'string' ? row.runnerUpIdentityId : '',
          similarity: Number(row.similarity) || 0,
          runnerUpSimilarity: Number(row.runnerUpSimilarity) || 0,
          margin: Number(row.margin) || 0,
          model: String(row.model ?? ''),
          tier: String(row.tier ?? ''),
          meetsThreshold: Boolean(row.meetsThreshold),
        });
      } catch {
        continue;
      }
    }
  }
  faceProposalCache = { mtimeMs, byRel };
  return byRel;
}

// The headshot index contains local provenance and absolute source paths. Those
// are useful to the extractor but are not part of the browser contract.
function publicPhoto<T extends { source?: string; relPath?: string }>(photo: T): Omit<T, 'source' | 'relPath'> {
  const safe = { ...photo } as Record<string, unknown>;
  delete safe.source;
  delete safe.relPath;
  return safe as Omit<T, 'source' | 'relPath'>;
}

async function quarantineDuplicateUpload(filePath: string): Promise<void> {
  const dir = path.join(path.dirname(filePath), '.quarantine', 'duplicate');
  await mkdir(dir, { recursive: true });
  const base = path.basename(filePath);
  let target = path.join(dir, base);
  let n = 1;
  while (true) {
    try {
      await rename(filePath, target);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'EEXIST' && code !== 'EPERM') {
        // A transport-copy cleanup failure must not turn a successful dedupe
        // response into a failed upload.
        await unlink(filePath).catch(() => undefined);
        return;
      }
      target = path.join(dir, `${base}.${n++}`);
    }
  }
}

// How long a claimed job may sit in 'processing' before its worker is presumed
// dead, and how many times a job may be claimed before it is failed for good.
const WORKER_LEASE_SECONDS = Number(process.env.OCRDOCS_WORKER_LEASE_SECONDS || 900);
const MAX_JOB_ATTEMPTS = Number(process.env.OCRDOCS_MAX_JOB_ATTEMPTS || 3);

// â€” Resilience ladder state (see server/services/ocrFallbackDirector.ts) ------
// `lastWorkerPollAtMs` is the liveness signal the ladder runs on: every worker
// poll â€” including an empty claim that returns 204 â€” refreshes it, so "nobody
// is polling us" is directly observable without adding a heartbeat endpoint or
// a second source of truth. `resilienceState` is the latest ladder snapshot,
// surfaced read-only on /api/health so an operator can see which rung is active
// before a user notices anything.
let lastWorkerPollAtMs: number | null = null;
let resilienceState: DirectorState | null = null;
// Set by startServer(): when a single upload or batch lands while no worker is
// polling, kick the local Tesseract fallback after a short grace period so the
// document resolves locally instead of waiting for the next ladder cycle.
let scheduleLocalFallbackSoon: (() => void) | null = null;

// Field extraction runs 99 regexes synchronously on the request thread, so an
// unbounded document would block the event loop for every other request. The
// text is untrusted (it comes out of an uploaded file, or back from a worker),
// so it is capped before matching rather than trusted to be a sane size.
const MAX_EXTRACTION_TEXT_CHARS = Number(process.env.OCRDOCS_MAX_EXTRACTION_TEXT_CHARS || 2_000_000);

// â€” Batch import (`ocr.local`) configuration. Read at module scope to mirror the
// other operational flags above (WORKER_LEASE_SECONDS etc.). env.ts is
// intentionally NOT modified for import flags â€” see docs/GX10_DEPLOYMENT.md.
const IMPORT_ROOT =
  process.env.OCRDOCS_IMPORT_ROOT ||
  (process.platform === 'win32' ? 'C:\\NVIDIA-Workbench\\ocr' : path.join(process.cwd(), 'storage', 'ocr'));
const QUEUED_DIR = process.env.OCRDOCS_QUEUED_DIR || path.join(IMPORT_ROOT, 'queued');
const PARSED_DIR = process.env.OCRDOCS_PARSED_DIR || path.join(IMPORT_ROOT, 'parsed');
const PREPARSE_SCRIPT_PATH = process.env.OCRDOCS_PREPARSE_SCRIPT || path.join(process.cwd(), 'scripts', 'pre-parse.sh');
const PREPARSE_SHELL: PreparseShell =
  process.env.OCRDOCS_PREPARSE_SHELL === 'node'
    ? 'node'
    : process.env.OCRDOCS_PREPARSE_SHELL === 'wsl'
      ? 'wsl'
      : process.env.OCRDOCS_PREPARSE_SHELL === 'bash'
        ? 'bash'
        : process.platform === 'win32'
          ? 'wsl'
          : 'bash';
const IMPORT_MAX_FILES = Number(process.env.OCRDOCS_IMPORT_MAX_FILES) || 50000;
const IMPORT_MAX_TOTAL_MB = Number(process.env.OCRDOCS_IMPORT_MAX_TOTAL_MB) || 51200;

// Side-effect-free at construction (mkdirs are deferred to stageImport), so
// instantiating at module scope is safe for every test that imports server.ts.
const importService = createImportService({
  documentRepo,
  jobRepo,
  queuedDir: QUEUED_DIR,
  parsedDir: PARSED_DIR,
  preparseScript: PREPARSE_SCRIPT_PATH,
  preparseShell: PREPARSE_SHELL,
  maxFiles: IMPORT_MAX_FILES,
  maxTotalMb: IMPORT_MAX_TOTAL_MB,
});

/**
 * Quote a CSV cell, neutralising spreadsheet formula injection.
 *
 * Field values come out of untrusted uploaded documents. A value beginning
 * with =, +, - or @ is executed as a formula when the CSV is opened in Excel
 * or Sheets, so a crafted document could run a command on a reviewer's
 * machine. Prefixing a single quote makes the cell inert while keeping the
 * text readable.
 */
function csvEscape(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

// pdf-parse v2 prefixes each page with a "-- N of M --" marker. A scanned PDF
// with no text layer still returns those markers, so a bare non-empty check
// used to mark scans as "extracted" with zero fields and never send them to
// the OCR worker. Strip the markers and require real alphanumeric content.
const PDF_PAGE_MARKER_RE = /^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gm;
function hasMeaningfulNativeText(text: string): boolean {
  const cleaned = text.replace(PDF_PAGE_MARKER_RE, ' ').replace(/\s+/g, ' ').trim();
  const alnum = (cleaned.match(/[A-Za-z0-9]/g) || []).length;
  return alnum >= 8;
}

function capExtractionText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXTRACTION_TEXT_CHARS) {
    return { text, truncated: false };
  }
  return { text: text.slice(0, MAX_EXTRACTION_TEXT_CHARS), truncated: true };
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

// Fails closed: with no DGX_WORKER_TOKEN configured, every worker endpoint
// is unreachable rather than silently open. Typed as express.RequestHandler
// (not hand-written param types) so it stays generic-compatible with
// whatever route params the handler chained after it declares.
const requireWorkerAuth: express.RequestHandler = (req, res, next) => {
  const token = process.env.DGX_WORKER_TOKEN;
  if (!token) {
    res.status(503).json({ error: 'DGX worker endpoints are not configured (DGX_WORKER_TOKEN unset).' });
    return;
  }
  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided || !constantTimeEquals(provided, token)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};

/**
 * Batch-import bearer guard for the `ocr.local` workflow. Mirrors
 * requireWorkerAuth: fails closed when OCRDOCS_IMPORT_ENABLED != true or when
 * OCRDOCS_IMPORT_TOKEN is unset, then constant-time-compares the bearer token.
 */
const requireImportAuth: express.RequestHandler = (req, res, next) => {
  if (process.env.OCRDOCS_IMPORT_ENABLED !== 'true') {
    res.status(503).json({ error: 'Batch import is disabled (OCRDOCS_IMPORT_ENABLED != true).' });
    return;
  }
  const token = process.env.OCRDOCS_IMPORT_TOKEN || '';
  if (!token) {
    res.status(503).json({ error: 'Import token not configured (OCRDOCS_IMPORT_TOKEN unset).' });
    return;
  }
  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided || !constantTimeEquals(provided, token)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};

function toExtractedField(r: ExtractionResult): ExtractedField {
  const validationStatus: ValidationStatus = r.isValid === true ? 'valid' : r.isValid === false ? 'invalid' : 'pending';
  return {
    name: r.fieldName,
    value: r.canonicalValue ?? r.extractedValue,
    confidence: r.confidence,
    sourceSection: r.contextSnippet ?? null,
    validated: typeof r.isValid === 'boolean',
    validationStatus,
    correctedValue: null,
    approved: false,
    category: r.category,
  };
}

// Lazy initialization for Google GenAI client
let aiClient: GoogleGenAI | null = null;
function getAIClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.warn('WARNING: GEMINI_API_KEY is not set in the environment.');
    }
    aiClient = new GoogleGenAI({
      apiKey: apiKey || '',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// The release updater writes a non-secret marker beside dist. Reading it at
// startup lets the health endpoint prove which immutable release is actually
// serving requests, rather than merely proving that some process is alive.
function readBuildCommit(): string {
  const fromEnv = process.env.OCRDOCS_BUILD_COMMIT?.trim();
  if (fromEnv) return fromEnv.slice(0, 64);
  try {
    return readFileSync(path.join(process.cwd(), '.ocrdocs-release'), 'utf8').trim().slice(0, 64) || 'development';
  } catch {
    return 'development';
  }
}

const BUILD_COMMIT = readBuildCommit();

type RuntimeDataHealth = {
  status: 'ok' | 'degraded';
  warnings: string[];
  database: { documents: number; byStatus: Record<string, number> };
  jobs: { total: number; byStatus: Record<string, number>; queued: number; processing: number };
  originalFiles: { checked: number; missing: number };
  criticalFields: { valid: number; invalid: number; protectedInvalid: number; empty: number };
  medicare: {
    sourcePath: string;
    sourceExists: boolean;
    sourceBytes: number | null;
    loaded: boolean;
    loadedAt: string | null;
    patients: number;
    sourceRows: number;
  };
};

let runtimeDataHealthCache: { at: number; value: RuntimeDataHealth } | null = null;

// The deep audit below stats every stored original, so its result is cached.
// The updater health gate only needs build_commit (always computed fresh), so
// a cached deep block never delays a deployment; /api/health?deep=1 forces a
// fresh audit for an operator who wants one right now.
const HEALTH_DEEP_TTL_MS = Math.max(0, Number(process.env.OCRDOCS_HEALTH_DEEP_TTL_SECONDS ?? '30') * 1000);

/**
 * Lightweight, PHI-free runtime data diagnostics. A healthy process can still
 * be serving an empty/degraded data directory, so deployments must be able to
 * distinguish "HTTP is up" from "the authorised corpus is mounted".
 */
function runtimeDataHealth(forceFresh = false): RuntimeDataHealth {
  const now = Date.now();
  if (!forceFresh && runtimeDataHealthCache && now - runtimeDataHealthCache.at < HEALTH_DEEP_TTL_MS) {
    return runtimeDataHealthCache.value;
  }
  const medicarePath = medicareIndexPath();
  let medicareSourceExists = false;
  let medicareSourceBytes: number | null = null;
  try {
    const stat = statSync(medicarePath);
    medicareSourceExists = stat.isFile();
    medicareSourceBytes = stat.size;
  } catch {
    // Missing source is represented in the response below.
  }
  const medicareMeta = db.prepare('SELECT row_count, loaded_at FROM medicare_index_meta WHERE id = 1').get() as
    { row_count: number; loaded_at: string } | undefined;
  const medicarePatients = db.prepare('SELECT COUNT(*) AS count FROM medicare_patients').get() as { count: number };
  const reconciliationRows = db
    .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'corpus_reconciliation'")
    .get() as { count: number };
  const warnings: string[] = [];
  if (!medicareSourceExists) warnings.push('medicare_source_missing');
  if (medicareSourceExists && !medicareMeta) warnings.push('medicare_source_not_imported');
  if (medicareMeta && medicarePatients.count !== medicareMeta.row_count) {
    warnings.push('medicare_metadata_count_mismatch');
  }
  if (reconciliationRows.count > 0) {
    const reconciled = db.prepare('SELECT COUNT(*) AS count FROM corpus_reconciliation').get() as { count: number };
    if (reconciled.count === 0) warnings.push('corpus_reconciliation_empty');
  }
  const originalRows = db.prepare('SELECT original_path FROM documents').all() as Array<{ original_path: string }>;
  const missingOriginalFiles = originalRows.reduce((count, row) => count + (existsSync(row.original_path) ? 0 : 1), 0);
  if (missingOriginalFiles > 0) warnings.push('original_files_missing');
  const criticalAuditTable = db
    .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'critical_field_audit'")
    .get() as { count: number };
  const criticalFields = { valid: 0, invalid: 0, protectedInvalid: 0, empty: 0 };
  if (criticalAuditTable.count > 0) {
    for (const row of db
      .prepare('SELECT verdict, COUNT(*) AS count FROM critical_field_audit GROUP BY verdict')
      .all() as Array<{ verdict: string; count: number }>) {
      if (row.verdict === 'valid') criticalFields.valid = row.count;
      if (row.verdict === 'invalid') criticalFields.invalid = row.count;
      if (row.verdict === 'protected_invalid') criticalFields.protectedInvalid = row.count;
      if (row.verdict === 'empty') criticalFields.empty = row.count;
    }
    if (criticalFields.invalid > 0) warnings.push('critical_fields_need_review');
  }
  const jobsByStatus: Record<string, number> = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all() as Array<{
    status: string;
    count: number;
  }>) {
    jobsByStatus[row.status] = row.count;
  }
  const jobs = {
    total: Object.values(jobsByStatus).reduce((sum, count) => sum + count, 0),
    byStatus: jobsByStatus,
    queued: jobsByStatus.queued ?? 0,
    processing: jobsByStatus.processing ?? 0,
  };
  if (jobs.queued > 0 || jobs.processing > 0) warnings.push('jobs_pending');
  const result: RuntimeDataHealth = {
    status: warnings.length === 0 ? 'ok' : 'degraded',
    warnings,
    database: {
      documents: documentRepo.count(),
      byStatus: documentRepo.countByStatus(),
    },
    jobs,
    originalFiles: { checked: originalRows.length, missing: missingOriginalFiles },
    criticalFields,
    medicare: {
      sourcePath: medicarePath,
      sourceExists: medicareSourceExists,
      sourceBytes: medicareSourceBytes,
      loaded: Boolean(medicareMeta),
      loadedAt: medicareMeta?.loaded_at ?? null,
      patients: medicarePatients.count,
      sourceRows: medicareMeta?.row_count ?? 0,
    },
  };
  runtimeDataHealthCache = { at: now, value: result };
  return result;
}

// Health check and component diagnostic endpoint
app.get('/api/health', (req, res) => {
  const dgxWorkerConfigured = Boolean(process.env.DGX_WORKER_TOKEN);
  res.json({
    status: 'ok',
    service: 'ocrdocs-banking-ocr',
    build_commit: BUILD_COMMIT,
    timestamp: new Date().toISOString(),
    data: runtimeDataHealth(req.query.deep === '1'),
    services: {
      ocr_worker: { available: true, mode: 'live' },
      dgx_worker: { available: dgxWorkerConfigured, mode: dgxWorkerConfigured ? 'live' : 'unconfigured' },
    },
    // Read-only view of the fallback ladder (which rung is active, how many
    // escalations, breaker watermarks). Null until the server runtime starts.
    resilience: resilienceState,
  });
});

// Service availability matrix endpoint (Stage 4 Contract)
app.get('/api/services/status', (_req, res) => {
  const dgxWorkerConfigured = Boolean(process.env.DGX_WORKER_TOKEN);

  const statuses: ServiceAvailabilityResponse[] = [
    {
      service: 'ocr_worker',
      mode: 'live',
      available: true,
      reason: undefined,
    },
    {
      service: 'dgx_worker',
      mode: dgxWorkerConfigured ? 'live' : 'unconfigured',
      available: dgxWorkerConfigured,
      reason: dgxWorkerConfigured ? undefined : 'DGX_WORKER_TOKEN not configured; no DGX worker can authenticate.',
    },
  ];

  res.json(statuses);
});

// Serve the Production DGX Scripts for download or curl
app.get('/api/scripts/:scriptName', requireWorkerAuth, async (req: express.Request<{ scriptName: string }>, res) => {
  const { scriptName } = req.params;
  const allowed = [
    'dgx_setup.sh',
    'ocr_spark_engine.py',
    'ocr_hybrid.py',
    'ocr_paddle_vl.py',
    'ocr_qwen_merge.py',
    'ocr_chandra.py',
    'ocr_llamaparse.py',
    'ocr_llamacloud.py',
    'ocr_gates.py',
    'ocr_question_score.py',
    'ocr_agent_verify.py',
    'ocr_doc_pipeline.py',
    'vllm_services.sh',
    'deploy.sh',
    'check_dgx_codebase.sh',
  ];
  if (!allowed.includes(scriptName)) {
    return res.status(404).json({ error: 'Script not found. Valid: ' + allowed.join(', ') });
  }

  const scriptPath = path.join(process.cwd(), 'scripts', scriptName);
  try {
    const fs = await import('fs/promises');
    const content = await fs.readFile(scriptPath, 'utf-8');
    res.setHeader('Content-Type', scriptName.endsWith('.py') ? 'text/x-python' : 'text/x-sh');
    res.setHeader('Content-Disposition', `attachment; filename="${scriptName}"`);
    return res.send(content);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to read script: ' + errorMessage(err) });
  }
});

// DGX Remote Telemetry Ingestion & Audit Reports

/**
 * The bounded, known-fields-only view of a DGX telemetry report (see
 * normalizeTelemetryReport). Every field is a capped string because the report
 * is untrusted input rendered into an operator UI.
 */
interface TelemetryReport {
  receivedAt: string;
  sourceIp: string;
  hostname?: string;
  currentUser?: string;
  timestamp?: string;
  architecture?: string;
  kernel?: string;
  cpuModel?: string;
  memTotal?: string;
  gpuInfo?: string;
  nvidiaSmiVersion?: string;
  inputFilesCount?: string;
  pythonDiagnostics?: string;
  directoryTree?: string;
  errorLog?: string;
}

let latestDgxTelemetryReport: TelemetryReport | null = null;
const dgxReportHistory: TelemetryReport[] = [];

/** Message of a caught error; `catch` binds `unknown`, so narrow before use. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Node errno code of a caught error (e.g. "EEXIST"), or undefined when it has none. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return code === undefined || code === null ? undefined : String(code);
}

/** Truncate an untrusted value to a bounded string, or drop it entirely. */
function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  const str = String(value);
  return str.length > maxLength ? `${str.slice(0, maxLength)}â€¦ [truncated]` : str;
}

/**
 * Telemetry arrives from a remote machine, so it is untrusted input rendered
 * into an operator UI. Only known fields are kept, each length-capped: the
 * previous handler spread the entire request body into memory, letting any
 * caller retain up to the 10MB JSON limit per report across 20 history slots.
 */
function normalizeTelemetryReport(body: unknown, sourceIp: string): TelemetryReport {
  // Untrusted input: read it as a bag of unknown fields and let boundedString()
  // decide which of them is a usable, length-capped string.
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  return {
    receivedAt: new Date().toISOString(),
    sourceIp,
    hostname: boundedString(fields.hostname, 256),
    currentUser: boundedString(fields.currentUser, 256),
    timestamp: boundedString(fields.timestamp, 64),
    architecture: boundedString(fields.architecture, 128),
    kernel: boundedString(fields.kernel, 256),
    cpuModel: boundedString(fields.cpuModel, 256),
    memTotal: boundedString(fields.memTotal, 64),
    gpuInfo: boundedString(fields.gpuInfo, 2_000),
    nvidiaSmiVersion: boundedString(fields.nvidiaSmiVersion, 128),
    inputFilesCount: boundedString(fields.inputFilesCount, 32),
    pythonDiagnostics: boundedString(fields.pythonDiagnostics, 8_000),
    directoryTree: boundedString(fields.directoryTree, 16_000),
    errorLog: boundedString(fields.errorLog, 8_000),
  };
}

app.post('/api/dgx/telemetry-report', requireWorkerAuth, (req, res) => {
  try {
    const sourceIp = String(req.ip || req.headers['x-forwarded-for'] || 'remote-dgx').slice(0, 128);
    latestDgxTelemetryReport = normalizeTelemetryReport(req.body, sourceIp);

    dgxReportHistory.unshift(latestDgxTelemetryReport);
    if (dgxReportHistory.length > 20) dgxReportHistory.pop();

    console.log(
      `[DGX-TELEMETRY] Report from ${latestDgxTelemetryReport.hostname || 'unknown host'} (${latestDgxTelemetryReport.currentUser || 'unknown user'})`,
    );

    return res.json({
      status: 'received',
      timestamp: latestDgxTelemetryReport.receivedAt,
      hostname: latestDgxTelemetryReport.hostname,
      inputFilesCount: latestDgxTelemetryReport.inputFilesCount,
    });
  } catch (err) {
    return res.status(400).json({ error: 'Invalid report payload: ' + errorMessage(err) });
  }
});

app.get('/api/dgx/telemetry-report', (_req, res) => {
  if (!latestDgxTelemetryReport) {
    return res.json({
      hasReport: false,
      message: 'No report received yet. Run check_dgx_codebase.sh on your DGX cluster to send telemetric diagnostics.',
      historyCount: 0,
    });
  }
  return res.json({
    hasReport: true,
    latest: latestDgxTelemetryReport,
    historyCount: dgxReportHistory.length,
  });
});

// Chat fallback chain: every configured LLM is attempted, in order, until one
// answers. Local hub first (all of its advertised models), then Hinoki, then
// Gemini. A provider without credentials is skipped, never fatal.
type ChatProvider = { name: string; baseUrl: string; apiKey: string; models: string[] };

const CHAT_TIMEOUT_MS = Math.max(5000, Number(process.env.OCRDOCS_CHAT_TIMEOUT_MS) || 45000);
// The local hub's currently active model can take ~40 s while a cloud model
// answers in ~1 s. Cap the hub attempt so the fallback stays interactive.
const HUB_TIMEOUT_MS = Math.max(5000, Number(process.env.OCRDOCS_CHAT_HUB_TIMEOUT_MS) || 20000);

async function hubModels(baseUrl: string): Promise<string[]> {
  const configured = (process.env.OCRDOCS_CHAT_MODELS || '')
    .split(',').map((m) => m.trim()).filter(Boolean);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json() as { data?: Array<{ id?: string }> };
      const live = (data.data || []).map((m) => m.id).filter((id): id is string => Boolean(id));
      if (live.length > 0) return [...new Set([...configured, ...live])];
    }
  } catch {
    // hub model discovery is optional; configured models still get tried
  }
  return configured;
}

async function openAICompatibleReply(
  provider: ChatProvider, model: string,
  messages: Array<{ role: string; content: string }>, systemInstruction: string,
): Promise<string> {
  const res = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemInstruction },
        ...messages.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content })),
      ],
      temperature: 0.7,
      stream: false,
    }),
    signal: AbortSignal.timeout(provider.name === 'hub' ? HUB_TIMEOUT_MS : CHAT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content;
  if (!text || !text.trim()) throw new Error('empty reply');
  return text;
}

async function geminiReply(
  model: string, messages: Array<{ role: string; content: string }>, systemInstruction: string,
): Promise<string> {
  const response = await getAIClient().models.generateContent({
    model,
    contents: messages.map((m) => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.content }] })),
    config: { systemInstruction, temperature: 0.7 },
  });
  return response.text || '';
}

// Multi-turn chat with LLM fallback (local hub models -> Hinoki -> Gemini).
app.post('/api/chat', async (req, res) => {
  try {
    const { messages, systemInstruction } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "Missing or invalid 'messages' array" });
    }

    const defaultSystemInstruction =
      'You are a Senior Australian Banking OCR Systems Architect. ' +
      'You specialize in enterprise OCR pipelines, a multi-pass Tesseract/PaddleOCR/EasyOCR/Surya ensemble running on NVIDIA DGX (Grace Blackwell) GPU clusters, ' +
      'VRAM throttling, CUDA stream concurrency, DuckDB integration, APRA banking regulatory formats, ' +
      'and ultra-high recall typo-tolerant regex extraction across Australian mortgage, credit card, ' +
      'and KYC banking application forms. Give clear, production-grade technical guidance with code snippets.';
    const instruction = systemInstruction || defaultSystemInstruction;

    const providers: ChatProvider[] = [];
    const hubUrl = process.env.OCRDOCS_CHAT_HUB_URL || 'http://127.0.0.1:5555/v1';
    providers.push({ name: 'hub', baseUrl: hubUrl, apiKey: process.env.OCRDOCS_CHAT_HUB_KEY || '', models: await hubModels(hubUrl) });
    const hinokiKey = process.env.HINOKI_API_KEY || '';
    if (hinokiKey) {
      providers.push({
        name: 'hinoki',
        baseUrl: process.env.HINOKI_BASE_URL || 'https://inference.hinoki.security/v1',
        apiKey: hinokiKey,
        models: (process.env.HINOKI_MODELS || process.env.HINOKI_MODEL || 'hinoki-offensive')
          .split(',').map((m) => m.trim()).filter(Boolean),
      });
    }
    const geminiKey = process.env.GEMINI_API_KEY || '';
    if (geminiKey) {
      providers.push({ name: 'gemini', baseUrl: '', apiKey: geminiKey, models: [process.env.GEMINI_MODEL || 'gemini-2.5-flash'] });
    }

    const errors: Array<{ provider: string; model: string; error: string }> = [];
    for (const provider of providers) {
      for (const model of provider.models) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const reply = provider.name === 'gemini'
              ? await geminiReply(model, messages, instruction)
              : await openAICompatibleReply(provider, model, messages, instruction);
            if (!reply.trim()) throw new Error('empty reply');
            return res.json({ reply, provider: provider.name, model, attempts: errors.length + 1 });
          } catch (error) {
            const detail = errorMessage(error).slice(0, 160);
            errors.push({ provider: provider.name, model, error: detail });
            // A slow local model already consumed the full per-call timeout; a
            // second identical wait would double the user-visible latency. Only
            // retry fast failures (upstream 5xx, connection reset).
            if (/timeout|aborted/i.test(detail)) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      }
    }

    console.error('Chat API Error: no provider answered', errors);
    return res.status(502).json({
      error: 'No configured LLM answered (tried all models)',
      attempts: errors.length,
      providers: providers.map((p) => p.name),
    });
  } catch (error) {
    console.error('Chat API Error:', error);
    return res.status(500).json({
      error: errorMessage(error) || 'Failed to communicate with the LLM providers',
    });
  }
});

// Real document intake: stores the upload, enqueues a job, and for native
// (digital-text) PDFs extracts and persists fields immediately. Scanned PDFs
// and images have no local OCR path yet â€” they stay queued pending the DGX
// worker (Phase 2) and are reported honestly as such, not faked.
app.post('/api/documents', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded. Use multipart form field 'file'." });
    }

    const fileBuffer = await readFile(req.file.path);
    const contentHash = createHash('sha256').update(fileBuffer).digest('hex');

    // Identical bytes are the same document. Re-uploading one (easy to do when
    // bulk-ingesting a folder) should not create a second row, store a second
    // copy of the PII, or spend another GPU pass on work already done. Use
    // POST /api/documents/:id/reprocess to deliberately re-run a document.
    const existing = documentRepo.getByContentHash(contentHash);
    if (existing) {
      await quarantineDuplicateUpload(req.file.path);
      const extractions = extractionRepo.getExtractionsByDocument(existing.id);
      return res.status(200).json({
        document: existing,
        jobs: jobRepo.getByDocument(existing.id),
        extraction: extractions.length ? extractionRepo.getFullResult(extractions[0].id) : null,
        duplicate: true,
        message: `Identical content already uploaded as "${existing.filename}". Returning the existing document instead of processing it again.`,
      });
    }

    const inserted = documentRepo.insertDeduped({
      filename: req.file.originalname,
      originalPath: req.file.path,
      contentHash,
      mimeType: req.file.mimetype,
    });
    if (!inserted.inserted) {
      await quarantineDuplicateUpload(req.file.path);
      const extractions = extractionRepo.getExtractionsByDocument(inserted.document.id);
      return res.status(200).json({
        document: inserted.document,
        jobs: jobRepo.getByDocument(inserted.document.id),
        extraction: extractions.length ? extractionRepo.getFullResult(extractions[0].id) : null,
        duplicate: true,
        message: `Identical content already uploaded as "${inserted.document.filename}". Returning the existing document instead of processing it again.`,
      });
    }
    const document = inserted.document;

    const job = jobRepo.enqueue({ documentId: document.id });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const isPdf = req.file.mimetype === 'application/pdf' || ext === '.pdf';
    const isPlainTextFormat = ext === '.txt' || ext === '.xml' || ext === '.json';

    if (!isPdf && !isPlainTextFormat) {
      scheduleLocalFallbackSoon?.();
      return res.status(202).json({
        document,
        job,
        status: 'needs_ocr',
        message: 'Queued for OCR. A worker (or the local Tesseract fallback) will process it.',
      });
    }

    // Optimistically mark processing while probing native text; if there is no
    // usable text layer the job is returned to the queue for OCR instead of
    // being failed. Previously a scanned PDF was marked failed here and no
    // worker would ever claim it.
    jobRepo.markProcessing(job.id);

    let text = '';
    let engineUsed = 'native-pdf-text';
    try {
      if (isPdf) {
        const parser = new PDFParse({ data: fileBuffer });
        try {
          const result = await parser.getText();
          text = result.text ?? '';
        } finally {
          await parser.destroy();
        }
      } else {
        engineUsed = 'native-text';
        text = fileBuffer.toString('utf8');
      }
    } catch (parseError) {
      console.warn(`[EXTRACT] Native text probe failed for document ${document.id}; queueing OCR:`, parseError);
      text = '';
    }

    if (!text.trim() || (isPdf && !hasMeaningfulNativeText(text))) {
      jobRepo.requeue(job.id);
      documentRepo.updateStatus(document.id, 'uploaded');
      scheduleLocalFallbackSoon?.();
      return res.status(202).json({
        document: documentRepo.getById(document.id),
        job: jobRepo.getById(job.id),
        status: 'needs_ocr',
        message: 'No usable native text layer found. Queued for OCR (worker or local fallback).',
      });
    }

    const capped = capExtractionText(text);
    if (capped.truncated) {
      console.warn(
        `[EXTRACT] Document ${document.id} text truncated to ${MAX_EXTRACTION_TEXT_CHARS} chars for matching`,
      );
    }
    const fields = extractBankFieldsFromText(capped.text).map(toExtractedField);
    const extraction = extractionRepo.createExtraction({
      documentId: document.id,
      rawText: capped.text,
      extractionVersion: extractionRepo.nextVersionForDocument(document.id),
      extractionJson: JSON.stringify({
        engineUsed,
        textTruncated: capped.truncated,
      }),
    });
    extractionRepo.insertFields(extraction.id, fields);

    jobRepo.markCompleted(job.id);
    documentRepo.updateStatus(document.id, 'extracted');

    return res.status(201).json({
      document: documentRepo.getById(document.id),
      job: jobRepo.getById(job.id),
      extraction: extractionRepo.getFullResult(extraction.id),
    });
  } catch (err) {
    console.error('Document upload/extraction error:', err);
    return res.status(500).json({ error: errorMessage(err) || 'Failed to process document upload' });
  }
});

app.get('/api/documents', (_req, res) => {
  res.json(documentRepo.getAll());
});

// Lightweight count endpoint for the status bar. The full document list is
// intentionally retained for API compatibility, but should not be fetched on
// every page load: a large queue can serialise megabytes and block the server.
app.get('/api/documents/count', (_req, res) => {
  let criticalInvalid = 0;
  const auditTable = db
    .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'critical_field_audit'")
    .get() as { count: number };
  if (auditTable.count > 0) {
    const row = db.prepare("SELECT COUNT(*) AS count FROM critical_field_audit WHERE verdict = 'invalid'").get() as {
      count: number;
    };
    criticalInvalid = row.count;
  }
  res.json({ count: documentRepo.count(), byStatus: documentRepo.countByStatus(), criticalInvalid });
});

/** PHI-free job queue totals. This endpoint never claims or mutates a job. */
app.get('/api/jobs/count', (_req, res) => {
  const byStatus: Record<string, number> = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all() as Array<{
    status: string;
    count: number;
  }>) {
    byStatus[row.status] = row.count;
  }
  res.json({
    count: Object.values(byStatus).reduce((sum, count) => sum + count, 0),
    byStatus,
    queued: byStatus.queued ?? 0,
    processing: byStatus.processing ?? 0,
  });
});

app.get('/api/documents/:id', (req, res) => {
  const document = documentRepo.getById(req.params.id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }
  const extractions = extractionRepo.getExtractionsByDocument(document.id);
  const jobs = jobRepo.getByDocument(document.id);
  return res.json({
    document,
    jobs,
    extractions: extractions.map((e) => extractionRepo.getFullResult(e.id)),
    photos: headshotService.photosForDocument(document.id).map(publicPhoto),
    rearLicences: rearLicenceService.forDocument(document.id),
  });
});

// Serve the worker-generated preview for a document, when one exists. The
// client falls back to /api/documents/:id/file on 404, so this can 404 freely
// for documents the worker never thumbnailed.
app.get('/api/documents/:id/thumb', (req: express.Request<{ id: string }>, res) => {
  const document = documentRepo.getById(req.params.id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }
  const thumb = thumbnailPathFor(document.id);
  if (!thumb) {
    return res.status(404).json({ error: 'No thumbnail for this document' });
  }
  const thumbExt = path.extname(thumb).slice(1).toLowerCase();
  res.setHeader('Content-Type', THUMB_MIME[thumbExt] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.sendFile(path.basename(thumb), { root: path.dirname(thumb) });
});

/** Sniff an image MIME type from its magic bytes (docx media preview). */
function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

/**
 * Extract the largest image embedded in a .docx (`word/media/*`) so an
 * Office-only licence record can show an inline preview. Returns the cached
 * file path, or null when the package has no readable media (text-only or a
 * broken export). Uses Python's stdlib zipfile, present on the GX10 image.
 */
function docxPreviewFromMedia(documentId: string, sourcePath: string, cacheBase: string): Promise<string | null> {
  return new Promise((resolve) => {
    const tmpPrefix = `${cacheBase}.docx-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
    const script = [
      'import sys, zipfile',
      'src, out = sys.argv[1], sys.argv[2]',
      'z = zipfile.ZipFile(src)',
      "exts = ('.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp')",
      "media = [n for n in z.namelist() if n.startswith('word/media/') and n.lower().endswith(exts)]",
      'if not media: sys.exit(3)',
      'best = max(media, key=lambda n: z.getinfo(n).file_size)',
      "open(out, 'wb').write(z.read(best))",
    ].join('\n');
    const render = spawn('python3', ['-c', script, sourcePath, tmpPrefix], { stdio: 'ignore' });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (ok && existsSync(tmpPrefix)) {
        try {
          const bytes = readFileSync(tmpPrefix);
          const ext = sniffImageMime(bytes);
          if (!ext) {
            unlinkSync(tmpPrefix);
            return resolve(null);
          }
          const target = `${cacheBase}.docx.${ext.split('/')[1]}`;
          renameSync(tmpPrefix, target);
          return resolve(target);
        } catch {
          /* fall through to cleanup */
        }
      }
      try {
        if (existsSync(tmpPrefix)) unlinkSync(tmpPrefix);
      } catch {
        /* ignore */
      }
      resolve(null);
    };
    const timer = setTimeout(() => {
      try {
        render.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(false);
    }, 15000);
    render.on('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    render.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0);
    });
  });
}

/**
 * High-resolution preview for the identity page's key-identifier panels and
 * the lightbox. Images are served straight from the original file at full
 * resolution. PDFs are rendered to a cached JPEG at up to 1600px on the long
 * edge with poppler's pdftoppm (present on the GX10 image), because the worker
 * thumbnail served by /thumb is only ~240px and a licence/passport number is
 * unreadable at that size. WordprocessingML (.docx) documents preview their
 * largest embedded `word/media/*` image when the package carries one. Falls
 * back with a 404 when the original is missing or the renderer is unavailable,
 * so the client can degrade to /thumb.
 */
app.get('/api/documents/:id/preview', async (req: express.Request<{ id: string }>, res) => {
  const document = documentRepo.getById(req.params.id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }
  const absolutePath = path.resolve(document.original_path);
  if (!existsSync(absolutePath)) {
    return res.status(404).json({ error: 'Original file is missing from storage' });
  }
  const mime = document.mime_type || '';
  if (mime.startsWith('image/')) {
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.sendFile(path.basename(absolutePath), { root: path.dirname(absolutePath) });
  }
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const docxCacheBase = path.join(THUMBS_ROOT, `${document.id}.preview`);
    const findCachedDocx = (): string | null => {
      for (const ext of ['png', 'jpeg', 'gif', 'webp', 'bmp']) {
        const candidate = `${docxCacheBase}.docx.${ext}`;
        try {
          if (existsSync(candidate) && statSync(candidate).mtimeMs >= statSync(absolutePath).mtimeMs) return candidate;
        } catch {
          /* keep looking */
        }
      }
      return null;
    };
    let cachedDocx = findCachedDocx();
    if (!cachedDocx) {
      try {
        mkdirSync(THUMBS_ROOT, { recursive: true });
      } catch {
        return res.status(404).json({ error: 'Preview cache is unavailable' });
      }
      cachedDocx = await docxPreviewFromMedia(document.id, absolutePath, docxCacheBase);
    }
    if (!cachedDocx) {
      return res.status(404).json({ error: 'No embedded image preview in this document' });
    }
    const ext = path.extname(cachedDocx).slice(1);
    const contentType =
      ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.sendFile(path.basename(cachedDocx), { root: path.dirname(cachedDocx) });
  }
  if (mime !== 'application/pdf') {
    return res.status(404).json({ error: 'No preview available for this document type' });
  }
  const cache = path.join(THUMBS_ROOT, `${document.id}.preview.jpg`);
  try {
    if (existsSync(cache) && statSync(cache).mtimeMs >= statSync(absolutePath).mtimeMs) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.sendFile(path.basename(cache), { root: path.dirname(cache) });
    }
  } catch {
    /* fall through to a fresh render */
  }
  try {
    mkdirSync(THUMBS_ROOT, { recursive: true });
  } catch {
    return res.status(404).json({ error: 'Preview cache is unavailable' });
  }
  const tmpPrefix = path.join(
    THUMBS_ROOT,
    `${document.id}.preview-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`,
  );
  const tmpFile = `${tmpPrefix}.jpg`;
  const render = spawn(
    'pdftoppm',
    ['-jpeg', '-f', '1', '-l', '1', '-singlefile', '-scale-to', '1600', absolutePath, tmpPrefix],
    { stdio: 'ignore' },
  );
  let settled = false;
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    if (ok && existsSync(tmpFile)) {
      try {
        renameSync(tmpFile, cache);
      } catch {
        /* a concurrent request may have populated the cache first */
      }
    }
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {
      /* ignore cleanup failure */
    }
    if (existsSync(cache)) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.sendFile(path.basename(cache), { root: path.dirname(cache) });
    }
    if (!res.headersSent) res.status(404).json({ error: 'Preview could not be rendered' });
  };
  const timer = setTimeout(() => {
    try {
      render.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    finish(false);
  }, 20000);
  render.on('error', () => {
    clearTimeout(timer);
    finish(false);
  });
  render.on('close', (code) => {
    clearTimeout(timer);
    finish(code === 0);
  });
});

// Serve a document''s original bytes for inline preview (default) or download
// (?download=1). Path + root are passed separately, not a bare absolute path
// -- see the /api/jobs/:id/file handler below for why that matters on Windows.
app.get('/api/documents/:id/file', (req: express.Request<{ id: string }>, res) => {
  const document = documentRepo.getById(req.params.id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }
  const absolutePath = path.resolve(document.original_path);
  const disposition = req.query.download ? 'attachment' : 'inline';
  const safeFilename = document.filename.replace(/"/g, '');
  res.setHeader('Content-Disposition', `${disposition}; filename="${safeFilename}"`);
  if (document.mime_type) {
    res.setHeader('Content-Type', document.mime_type);
  }
  return res.sendFile(path.basename(absolutePath), { root: path.dirname(absolutePath) }, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: 'Original file is missing from storage' });
    }
  });
});

/** 400 message for a bulk request left empty, naming any Office binaries the filter skipped. */
function noBulkFilesMessage(skipped: string[], fallback: string): string {
  if (skipped.length === 0) return fallback;
  const shown = skipped.slice(0, 5).join(', ') + (skipped.length > 5 ? `, +${skipped.length - 5} more` : '');
  return `Unsupported file type: Office binaries (.doc/.xls/.xlsx/.ppt/.pptx) are not supported -- convert to PDF or DOCX. Skipped: ${shown}`;
}

// Browser folder intake uses the same staged pre-parse pipeline as the
// authenticated batch importer. The original browser file is removed only
// after it has been copied into the private per-import staging directory.
//
// `bulkUpload` (not `upload.array`) is deliberate: the single-file filter calls
// back with an Error to reject, and multer turns that into an aborted request.
// One unsupported file in a folder would then take the whole batch down with it,
// and the quarantine stage below could never run. See upload.ts for the full
// reasoning.
app.post('/api/documents/batch', bulkUpload(IMPORT_MAX_FILES), async (req, res) => {
  const files = Array.isArray(req.files) ? (req.files as UploadedFile[]) : [];
  const skipped = skippedUploads(req);
  if (files.length === 0) {
    return res
      .status(400)
      .json({ error: noBulkFilesMessage(skipped, "No files uploaded. Use multipart form field 'files'.") });
  }
  let importId: string | null = null;
  try {
    // Browsers send the folder-relative path out-of-band; it is provenance
    // only. The work tree is still flattened by the server, never by the
    // client trusting a path as a filesystem location.
    let sourcePaths: string[] = [];
    const rawPaths = req.body && typeof req.body.paths === 'string' ? req.body.paths : '';
    if (rawPaths) {
      try {
        const parsed = JSON.parse(rawPaths);
        if (Array.isArray(parsed)) sourcePaths = parsed.map((value) => String(value));
      } catch {
        sourcePaths = [];
      }
    }
    // `paths` lists every part the client sent, in order, but req.files omits
    // any part the intake filter skipped. Pairing by index would then shift
    // every later file onto its neighbour's path, so walk both lists in order
    // and pair a file only with a path whose basename matches it.
    let cursor = 0;
    const stagedFiles = files.map((file) => {
      for (let j = cursor; j < sourcePaths.length; j += 1) {
        if (path.posix.basename(sourcePaths[j].replace(/\\/g, '/')) === file.originalname) {
          cursor = j + 1;
          return { ...file, sourcePath: sourcePaths[j] };
        }
      }
      return { ...file, sourcePath: file.originalname };
    });
    const staged = await importService.stageImport({ files: stagedFiles });
    importId = staged.importId;
    if (staged.files.length === 0) {
      importService.failImport(importId, 'no supported files remained after upload filtering', null);
      return res.status(400).json({ error: 'No supported files remained after upload filtering.' });
    }
    if (staged.limitExceeded) {
      importService.failImport(importId, 'import exceeds configured file/size limit; evidence retained', null);
      return res
        .status(413)
        .json({ error: 'Folder exceeds the configured file/size limit; source evidence was retained.' });
    }
    const prepared = await importService.runPreParse(importId);
    if (!prepared.ok) {
      importService.failImport(importId, prepared.stderr || 'pre-parse failed', prepared.code);
      return res.status(500).json({ error: 'Folder preparation failed', importId, code: prepared.code });
    }
    const finalized = await importService.finalize(importId);
    scheduleLocalFallbackSoon?.();
    // Anything the allow-list refused is now in the private quarantine with an
    // intake record; tell the caller how much and where, rather than hiding it.
    const quarantined = (staged.sourceFiles || []).filter((f) => f.outcome === 'unsupported').length;
    return res.status(202).json({
      importId,
      acceptedFiles: staged.files.length,
      queuedJobs: finalized.jobIds.length,
      quarantinedFiles: quarantined,
      skippedFiles: skipped,
      status: 'queued',
    });
  } catch (error) {
    if (importId) importService.failImport(importId, errorMessage(error), null);
    return res.status(500).json({ error: errorMessage(error) || 'Folder upload failed' });
  } finally {
    // Multer's disk files are temporary transport copies. The staged copy is
    // now the durable input; never leave an unreferenced duplicate in storage.
    await Promise.all(files.map((file) => unlink(file.path).catch(() => undefined)));
  }
});

// â€” Batch import (`ocr.local`) endpoints. Full pipeline lives in
// server/services/importService.ts: stage â†’ run pre-parse script (TARGET_DIR=$1)
// â†’ finalize (rename stagedâ†’parsed/<ts>, content-hash dedup, enqueue one OCR
// job per surviving file, identical to POST /api/documents). Auth mirrors
// requireWorkerAuth (fail-closed + constant-time).
app.post('/api/imports', requireImportAuth, bulkUpload(IMPORT_MAX_FILES), async (req, res) => {
  try {
    if (req.body && req.body.source === 'folder' && req.body.path) {
      const manifest = await importService.stageImport({ folder: String(req.body.path) });
      if (manifest.limitExceeded) {
        importService.failImport(
          manifest.importId,
          'import exceeds configured file/size limit; evidence retained',
          null,
        );
        return res.status(413).json({
          error: 'Import exceeds the configured file/size limit; source evidence was retained.',
          importId: manifest.importId,
        });
      }
      return res.status(202).json(manifest);
    }
    const files = Array.isArray(req.files) ? (req.files as UploadedFile[]) : [];
    if (files.length === 0) {
      return res.status(400).json({
        error: noBulkFilesMessage(
          skippedUploads(req),
          "No files provided. POST multipart 'files' or {source:'folder',path}.",
        ),
      });
    }
    const manifest = await importService.stageImport({ files });
    if (manifest.limitExceeded) {
      importService.failImport(manifest.importId, 'import exceeds configured file/size limit; evidence retained', null);
      return res.status(413).json({
        error: 'Import exceeds the configured file/size limit; source evidence was retained.',
        importId: manifest.importId,
      });
    }
    return res.status(202).json(manifest);
  } catch (err) {
    return res.status(400).json({ error: errorMessage(err) || 'Failed to stage import' });
  }
});

app.post('/api/imports/:id/run', requireImportAuth, async (req: express.Request<{ id: string }>, res) => {
  try {
    const record = importService.getRecord(req.params.id);
    if (record.status !== 'staged') {
      return res.status(404).json({ error: 'Import not found' });
    }
    const run = await importService.runPreParse(req.params.id);
    if (!run.ok) {
      importService.failImport(req.params.id, run.stderr, run.code);
      return res
        .status(500)
        .json({ importId: req.params.id, status: 'failed', stdout: run.stdout, stderr: run.stderr, code: run.code });
    }
    const { parsedDir, jobIds } = await importService.finalize(req.params.id);
    return res.status(200).json({
      importId: req.params.id,
      status: 'parsed',
      parsedDir,
      jobIds,
      stdout: run.stdout,
      stderr: run.stderr,
    });
  } catch (err) {
    return res.status(500).json({ error: errorMessage(err) || 'Failed to run import' });
  }
});

app.get('/api/imports/:id', requireImportAuth, (req: express.Request<{ id: string }>, res) => {
  try {
    return res.json(importService.getRecord(req.params.id));
  } catch {
    return res.status(404).json({ error: 'Import not found' });
  }
});

app.get('/api/imports', requireImportAuth, (_req, res) => {
  return res.json({ imports: importService.listRecords() });
});

// Head photos (scripts/extract_headshots.py output) served so the identities
// UI can show thumbnails/galleries. The index/provenance ledgers stay private:
// only crop assets under the mount are browser-reachable.
app.use(
  '/headshots',
  (req, res, next) => {
    const requested = req.path.replace(/^\/+/, '');
    if (requested === 'index.jsonl' || requested === 'provenance.jsonl' || requested.endsWith('/index.jsonl')) {
      return res.sendStatus(404);
    }
    return next();
  },
  express.static(HEADSHOTS_ROOT),
);
// Rear-side licence evidence is intentionally a separate private asset root;
// it must never be counted as a headshot or used as an identity thumbnail.
// Keep the sidecar ledgers unreachable even if the SPA fallback would otherwise
// turn an unknown path into a misleading 200 HTML response.
app.use('/rear-licences', (req, res, next) => {
  const requested = req.path.replace(/^\/+/, '');
  if (requested === 'index.jsonl' || requested === 'provenance.jsonl' || requested === 'report.json') {
    return res.sendStatus(404);
  }
  return next();
});
app.use('/rear-licences/assets', express.static(path.join(REAR_LICENCES_ROOT, 'assets')));

/**
 * Bounded, read-only evidence queue for images that are not safe to present as
 * an identity: unassigned headshot crops, detector-unverified crops, and rear
 * licence occurrences whose source document is not uniquely linked to a person.
 * It never mutates documents or assigns an identity.
 */
app.get('/api/unassigned/evidence', (req, res) => {
  const kind = req.query.kind === 'headshot' || req.query.kind === 'rear_licence' ? String(req.query.kind) : 'all';
  const state =
    req.query.state === 'unassigned' || req.query.state === 'needs_review' || req.query.state === 'assigned'
      ? String(req.query.state)
      : 'all';
  const rawLimit = Number.parseInt(typeof req.query.limit === 'string' ? req.query.limit : '100', 10);
  const rawOffset = Number.parseInt(typeof req.query.offset === 'string' ? req.query.offset : '0', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, rawLimit)) : 100;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

  const items: Array<Record<string, unknown>> = [];
  const proposals = faceProposals();
  if (kind === 'all' || kind === 'headshot') {
    for (const photo of headshotService.allPhotos()) {
      if (state !== 'all' && photo.assignmentState !== state) continue;
      const proposal = proposals.get(photo.relPath);
      items.push({
        evidenceId: `headshot:${photo.documentId}:${photo.crop}`,
        kind: 'headshot',
        documentId: photo.documentId,
        document: photo.document,
        page: photo.page,
        assignmentState: photo.assignmentState,
        verificationState: photo.verified ? 'verified' : 'needs_review',
        url: photo.url,
        // Advisory only: the matcher's nearest profile for this crop. The UI
        // resolves the profile name from the identities it already has.
        faceSuggestion: proposal
          ? {
              suggestedIdentityId: proposal.suggestedIdentityId,
              runnerUpIdentityId: proposal.runnerUpIdentityId,
              similarity: proposal.similarity,
              margin: proposal.margin,
              model: proposal.model,
              tier: proposal.tier,
              meetsThreshold: proposal.meetsThreshold,
            }
          : null,
      });
    }
  }
  if (kind === 'all' || kind === 'rear_licence') {
    // Live placement, so the queue agrees with what each identity page shows.
    for (const evidence of identityService.placeRearLicences(rearLicenceService.all())) {
      if (state !== 'all' && evidence.assignmentState !== state) continue;
      items.push({
        evidenceId: `rear:${evidence.occurrenceKey}`,
        kind: 'rear_licence',
        documentId: evidence.documentId,
        document: evidence.document,
        page: evidence.page,
        assignmentState: evidence.assignmentState,
        verificationState: evidence.verificationState,
        cardUrl: evidence.cardUrl,
        pageUrl: evidence.pageUrl,
        modelDecision: evidence.modelDecision,
        identityId: evidence.identityId,
        assignmentBasis: evidence.assignmentBasis,
        // The DOB printed on the rear card (yyyymmdd or ''): the queue sorts
        // unplaced rears by its month/year so a reviewer works through one
        // birth month at a time.
        rearDob: evidence.rearDob,
        assignmentEvidence: evidence.assignmentEvidence,
        assignmentHints: evidence.assignmentHints,
        assignmentReason: evidence.assignmentReason,
        rearExpiryMonthYear:
          evidence.evidence?.expiryMonth !== undefined && evidence.evidence?.expiryYear !== undefined
            ? `${evidence.evidence.expiryYear}${String(evidence.evidence.expiryMonth).padStart(2, '0')}`
            : null,
      });
    }
  }
  // Rear licences lead the queue (they carry the strongest machine-readable
  // evidence: card numbers, expiry and DOB), then headshots. Within the
  // unplaced rears, group by the rear card's birth month and year so the
  // month/year sweep the owner asked for is what the reviewer sees.
  const kindPriority = (kind_: unknown) => (String(kind_) === 'rear_licence' ? 0 : 1);
  const rearMonth = (item: Record<string, unknown>) => {
    // Expiry month/year (the big `03-99` back mark) leads: a reviewer sweeps
    // one expiry cohort at a time, then falls back to birth month/year.
    const expiry = typeof item.rearExpiryMonthYear === 'string' ? item.rearExpiryMonthYear : '';
    if (expiry.length === 6) return expiry;
    const dob = typeof item.rearDob === 'string' ? item.rearDob : '';
    return dob.length >= 6 ? dob.slice(0, 6) : '';
  };
  items.sort(
    (a, b) =>
      Number(!!a.identityId) - Number(!!b.identityId) ||
      kindPriority(a.kind) - kindPriority(b.kind) ||
      (rearMonth(a) || '999999').localeCompare(rearMonth(b) || '999999') ||
      String(a.document).localeCompare(String(b.document)) ||
      Number(a.page) - Number(b.page) ||
      String(a.evidenceId).localeCompare(String(b.evidenceId)),
  );
  const byKind: Record<string, number> = {};
  const byState: Record<string, number> = {};
  for (const item of items) {
    const k = String(item.kind);
    const s = String(item.assignmentState);
    byKind[k] = (byKind[k] ?? 0) + 1;
    byState[s] = (byState[s] ?? 0) + 1;
  }
  const page = items.slice(offset, offset + limit);
  return res.json({
    items: page,
    total: items.length,
    offset,
    limit,
    hasMore: offset + page.length < items.length,
    byKind,
    byState,
  });
});

// Identities: documents grouped by their extracted given_names + family_name
// + date_of_birth (see server/services/identityService.ts). No separate
// identities table -- the grouping is derived live from real extraction
// data, so it can never disagree with what the fields table actually says.

/**
 * The reviewer "done" mark for one profile: true when its root id or any
 * merged-away alias id carries the mark, so a profile reached through a
 * stale exact id still reports its state.
 */
function identityDoneFlag(identity: { identityId: string; mergedIdentityIds: string[] }): boolean {
  return identityReviewService.isDoneFor(
    identity.mergedIdentityIds.length > 0 ? identity.mergedIdentityIds : [identity.identityId],
  );
}

app.get('/api/identities', (req, res) => {
  const rawLimit = Array.isArray(req.query.unassigned_limit)
    ? req.query.unassigned_limit[0]
    : req.query.unassigned_limit;
  const rawOffset = Array.isArray(req.query.unassigned_offset)
    ? req.query.unassigned_offset[0]
    : req.query.unassigned_offset;
  const parsedLimit = Number.parseInt(typeof rawLimit === 'string' ? rawLimit : '200', 10);
  const parsedOffset = Number.parseInt(typeof rawOffset === 'string' ? rawOffset : '0', 10);
  const unassignedLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(0, parsedLimit)) : 200;
  const unassignedOffset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
  const snapshot = identityService.listIdentitiesAndUnassigned(
    unassignedLimit,
    unassignedOffset,
    rearLicenceService.all(),
  );
  return res.json({
    ...snapshot,
    // done flags feed the identity search's "exclude IDs marked as done" filter.
    identities: snapshot.identities.map((identity) => ({ ...identity, done: identityDoneFlag(identity) })),
    unassigned: snapshot.unassigned.map((document) => ({
      ...document,
      photos: document.photos.map(publicPhoto),
    })),
  });
});

app.get('/api/identities/:identityId', (req: express.Request<{ identityId: string }>, res) => {
  const identity = identityService.getIdentityDetail(req.params.identityId, rearLicenceService.all());
  if (!identity) {
    return res.status(404).json({ error: 'Identity not found' });
  }
  return res.json({
    ...identity,
    done: identityDoneFlag(identity),
    photos: identity.photos.map(publicPhoto),
  });
});

// Mark or clear the reviewer "done" state for one identity profile. The state
// is review-workflow data, not derived data: it lives in a JSON sidecar next
// to the database and a merged-away exact id is canonicalised to its live
// profile root, so the sidecar holds one entry per profile. An id that matches
// no live profile (root or merged alias) is a client error, not a silent write.
app.put('/api/identities/:identityId/done', (req: express.Request<{ identityId: string }>, res) => {
  const body = (req.body ?? {}) as { done?: unknown };
  if (typeof body.done !== 'boolean') {
    return res.status(400).json({ error: 'Body must be JSON: {"done": true|false}' });
  }
  const summary = identityService
    .listIdentities()
    .find(
      (candidate) =>
        candidate.identityId === req.params.identityId || candidate.mergedIdentityIds.includes(req.params.identityId),
    );
  if (!summary) {
    return res.status(404).json({ error: 'Identity not found' });
  }
  identityReviewService.markDone(summary.identityId, body.done);
  return res.json({ identityId: summary.identityId, done: body.done });
});

// ---------------------------------------------------------------------------
// Medicare index â€” the full archive PHI extraction, indexed in SQLite and
// served as a searchable/filterable/sortable page (the "Medicare" tab).
// These endpoints carry real patient PHI: same trust level as /api/identities.
// ---------------------------------------------------------------------------

/** Translate query-string params into a validated MedicareQuery. */
function parseMedicareQuery(query: Record<string, unknown>): MedicareQuery {
  const one = (key: string): string | undefined => {
    const v = query[key];
    if (Array.isArray(v)) return undefined;
    return typeof v === 'string' ? v : undefined;
  };
  const q = one('q');
  const medicareState = one('medicare_state');
  const nameStatus = one('name_status');
  const expiryState = one('expiry_state');
  const needsReview = one('needs_review');
  const afterpayState = one('afterpay_state');
  const dir = one('dir');
  return {
    q,
    medicareState:
      medicareState === 'verified' ||
      medicareState === 'failed' ||
      medicareState === 'unverifiable' ||
      medicareState === 'absent'
        ? medicareState
        : 'all',
    nameStatus:
      nameStatus === 'ok' || nameStatus === 'suspect' || nameStatus === 'form_label' || nameStatus === 'missing'
        ? nameStatus
        : 'all',
    expiryState:
      expiryState === 'with' ||
      expiryState === 'without' ||
      expiryState === 'expired' ||
      expiryState === 'expiring_soon'
        ? expiryState
        : 'all',
    sex: one('sex') || undefined,
    state: one('state') || undefined,
    needsReview: needsReview === 'only' || needsReview === 'clean' ? needsReview : 'all',
    afterpayState: afterpayState === 'used' || afterpayState === 'unused' ? afterpayState : 'all',
    sort: one('sort') || undefined,
    dir: dir === 'desc' ? 'desc' : 'asc',
    limit: one('limit') ? Number.parseInt(one('limit') as string, 10) : undefined,
    offset: one('offset') ? Number.parseInt(one('offset') as string, 10) : undefined,
  };
}

app.get('/api/medicare/summary', (_req, res) => {
  res.json({ ...getMedicareSummary(db), sortableColumns: MEDICARE_SORTABLE_COLUMNS });
});

// Compatibility picker: deterministic highest-quality retained patient that is
// complete (Medicare number + DOB + usable full name), checksum-verified and carries
// an effective unexpired expiry; once none remain it falls through to the rest of the
// retained pool in quality order. The response is the full patient row (incl. sources)
// so the UI can open it.
app.get('/api/medicare/random-valid', (_req, res) => {
  const patient = getNextValidMedicarePatient(db);
  if (!patient) {
    return res.status(404).json({ error: 'No retained Medicare patient is available' });
  }
  return res.json(patient);
});

// Afterpay ID generator — the simplified Medicare picker flow.
// 1) used: used/remaining/eligible counts + the mark-off history. `available`
//    counts retained unused profiles; `eligible` counts strict-first rows emitted
//    before the fallback retained pool (kept for API compatibility).
// 2) request: one click picks the next unused retained record — strict-eligible
//    (complete, checksum-verified, effective unexpired expiry) first, then the rest
//    of the retained pool in quality/completeness order — marks it used and returns
//    its details + refreshed counts.
// 3) next: next unused retained patient without marking (compatibility).
// 4) mark / DELETE mark: manual mark and undo (history).
app.get('/api/medicare/afterpay/used', (_req, res) => {
  return res.json(getMedicareAfterpayState(db));
});

app.post('/api/medicare/afterpay/request', (_req, res) => {
  const result = requestMedicareAfterpayId(db);
  if (!result) {
    return res.status(404).json({ error: 'No unused retained Medicare patient is available' });
  }
  return res.json(result);
});

app.get('/api/medicare/afterpay/next', (_req, res) => {
  const patient = getNextValidMedicarePatient(db, { unusedForAfterpay: true });
  if (!patient) {
    return res.status(404).json({ error: 'No unused retained Medicare patient is available' });
  }
  return res.json(patient);
});

app.post('/api/medicare/afterpay/mark', (req, res) => {
  const body = (req.body ?? {}) as { patientId?: unknown; patient_id?: unknown };
  const raw = typeof body.patientId === 'string' ? body.patientId : typeof body.patient_id === 'string' ? body.patient_id : '';
  const patientId = raw.trim();
  if (!patientId) {
    return res.status(400).json({ error: 'patientId is required' });
  }
  const result = markMedicareAfterpayUsed(db, patientId);
  if (!result) {
    return res.status(404).json({ error: 'Patient not found or not retained for Afterpay' });
  }
  return res.json(result);
});

app.delete('/api/medicare/afterpay/mark/:patientId', (req: express.Request<{ patientId: string }>, res) => {
  const removed = unmarkMedicareAfterpayUsed(db, req.params.patientId);
  return res.json({ removed, patientId: req.params.patientId });
});

app.get('/api/medicare/patients', (req, res) => {
  res.json(queryMedicarePatients(db, parseMedicareQuery(req.query as Record<string, unknown>)));
});

app.get('/api/medicare/patients/:patientId', (req: express.Request<{ patientId: string }>, res) => {
  const patient = getMedicarePatient(db, req.params.patientId);
  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }
  return res.json(patient);
});

// Full index (or the current filter) as CSV, mirroring the consolidated export.
app.get('/api/medicare/export.csv', (req, res) => {
  const rows = allMedicarePatients(db, parseMedicareQuery(req.query as Record<string, unknown>));
  // The expiry is exported in the owner's MM/YYYY display form using the effective
  // (five-year rolled-forward) stored value, and only when it passed the 09/2026-09/2031
  // raw detection rule. expiry_best_raw and expiry_tokens are deliberately NOT
  // exported: they still hold the raw detections the rule rejected, and a rejected expiry
  // is irrelevant by definition, so it must not leave through the export door.
  const header = [
    'patient_id',
    'name_display',
    'name_status',
    'medicare_number',
    'medicare_valid',
    'medicare_flags',
    'dob_iso',
    'sex',
    'mrn',
    'phone',
    'email',
    'address_full',
    'suburb',
    'state',
    'postcode',
    'expiry',
    'expiry_precision',
    'record_count',
    'completeness',
    'needs_review',
    'source_files',
    'afterpay_used_at',
  ];
  const lines = [header.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.patient_id,
        r.name_display ?? '',
        r.name_status ?? '',
        r.medicare_number ?? '',
        r.medicare_valid === '' || r.medicare_valid === null || r.medicare_valid === undefined
          ? ''
          : r.medicare_valid === 1
            ? 'yes'
            : 'no',
        r.medicare_flags ?? '',
        r.dob_iso ?? '',
        r.sex ?? '',
        r.mrn ?? '',
        r.phone ?? '',
        r.email ?? '',
        r.address_full ?? '',
        r.suburb ?? '',
        r.state ?? '',
        r.postcode ?? '',
        // MM/YYYY, or empty. The importer already cleared anything outside the raw
        // window; displayEffectiveExpiry formats the effective rolled-forward value.
        r.expiry_best_date ? displayEffectiveExpiry(r.expiry_best_date) : '',
        r.expiry_best_precision ?? '',
        r.record_count ?? '',
        r.completeness ?? '',
        r.needs_review ?? '',
        (r.sources ?? []).join('; '),
        r.afterpay_used_at ?? '',
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="medicare_index_${Date.now()}.csv"`);
  return res.send(lines.join('\n'));
});

// One-click export: every original file plus a single readable text summary
// of the consolidated field breakdown, zipped for the reviewer to hand off.
app.get('/api/identities/:identityId/export.zip', async (req: express.Request<{ identityId: string }>, res) => {
  const identity = identityService.getIdentityDetail(req.params.identityId);
  if (!identity) {
    return res.status(404).json({ error: 'Identity not found' });
  }

  const { default: archiver } = await import('archiver');
  const safeName = `${identity.givenNames}${identity.familyName}`.replace(/[^A-Za-z0-9]/g, '') || 'Identity';

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}_export.zip"`);

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', (err) => {
    console.error('Zip export error:', err);
    if (!res.headersSent) {
      res.status(500);
    }
    res.end();
  });
  archive.pipe(res);

  const lines: string[] = [
    identity.fullName,
    `Date of Birth: ${identity.dob}`,
    `Documents: ${identity.documentCount} (extracted ${identity.extractedCount}, pending ${identity.pendingCount}, failed ${identity.failedCount})`,
    '',
    '=== Consolidated Field Breakdown ===',
  ];
  for (const f of identity.fieldBreakdown) {
    lines.push(
      `${f.name}: ${f.value}  [confidence ${Math.round(f.confidence * 100)}%, ${f.approved ? 'approved' : 'unapproved'}, source: ${f.documentFilename}]`,
    );
  }
  lines.push('', '=== Source Documents ===');
  for (const { document } of identity.documents) {
    lines.push(`- ${document.filename} (status: ${document.status}, uploaded: ${document.uploaded_at})`);
  }
  archive.append(lines.join('\n'), { name: `${safeName}parseddata.txt` });

  for (const { document } of identity.documents) {
    const absolutePath = path.resolve(document.original_path);
    // Prefix with a short id slice: two source documents can share a filename
    // (e.g. two "scan.pdf" from different folders), which would otherwise
    // silently collide inside the zip's originals/ directory.
    archive.file(absolutePath, { name: `originals/${document.id.slice(0, 8)}_${document.filename}` });
  }

  await archive.finalize();
});

/**
 * Consolidated export: one row per document, one column per field, across the
 * whole corpus. This is the artifact an analyst actually wants out of a batch
 * run â€” the per-document exports in the UI answer "what did this document
 * say", this answers "what did all of them say".
 *
 * Reviewer corrections win over extracted values, because a corrected value is
 * the one a human vouched for. `<field>__approved` columns travel alongside so
 * a consumer can tell a reviewed value from an unreviewed one instead of
 * having to assume.
 */
app.get('/api/export/consolidated.csv', (_req, res) => {
  const documents = documentRepo.getAll();

  // Column set is the union of field names actually present, so the export
  // reflects real data rather than a hardcoded schema that could drift.
  const fieldNames: string[] = [];
  const perDocument = documents.map((doc) => {
    const extractions = extractionRepo.getExtractionsByDocument(doc.id);
    const latest = extractions.length ? extractions[0] : undefined;
    const rows = latest ? extractionRepo.getFields(latest.id) : [];
    const values = new Map<string, { value: string; approved: boolean }>();
    for (const row of rows) {
      if (!fieldNames.includes(row.field_name)) {
        fieldNames.push(row.field_name);
      }
      const effective = row.corrected_value ?? row.field_value;
      if (effective !== null) {
        values.set(row.field_name, { value: effective, approved: row.approved === 1 });
      }
    }
    return { doc, latest, values };
  });

  const header = [
    'document_id',
    'filename',
    'status',
    'uploaded_at',
    'content_hash',
    'extraction_version',
    'engine_used',
    ...fieldNames.flatMap((name) => [name, `${name}__approved`]),
  ];

  const lines = [header.map(csvEscape).join(',')];
  for (const { doc, latest, values } of perDocument) {
    let engineUsed = '';
    if (latest?.extraction_json) {
      try {
        engineUsed = JSON.parse(latest.extraction_json).engineUsed ?? '';
      } catch {
        // A malformed blob must not break the whole export.
      }
    }
    const row = [
      doc.id,
      doc.filename,
      doc.status,
      doc.uploaded_at,
      doc.content_hash ?? '',
      latest?.extraction_version ?? '',
      engineUsed,
      ...fieldNames.flatMap((name) => {
        const hit = values.get(name);
        return [hit?.value ?? '', hit ? (hit.approved ? 'yes' : 'no') : ''];
      }),
    ];
    lines.push(row.map(csvEscape).join(','));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ocrdocs_consolidated_${Date.now()}.csv"`);
  return res.send(lines.join('\n'));
});

/**
 * Export a reviewer-chosen set of identities as CSV: ONE ROW PER IDENTITY.
 *
 * This is the "add to cart" export. The identities list lets a reviewer tick the people
 * they care about, and this endpoint turns that selection into a single row each, led by
 * the three real headings (name, DOB, credit score) and the trace-sourced key identifiers
 * (passport / driver's licence) with their verification tier, then the remaining extracted
 * fields.
 *
 * `ids` is a comma-separated list of identityIds. Unknown ids are ignored rather than
 * erroring, so a stale selection cannot fail the whole export. With no `ids`, it exports
 * every identity, matching the "Export All" behaviour.
 */
app.get('/api/export/identities.csv', (req: express.Request<{ ids?: string }>, res) => {
  const all = identityService.listIdentities();
  // Express types a query param as string | ParsedQs | array; only strings (or an array
  // of them) are meaningful here.
  const rawIds = req.query.ids;
  const requested = (Array.isArray(rawIds) ? rawIds.join(',') : typeof rawIds === 'string' ? rawIds : '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const wanted = new Set(requested);
  const selected = wanted.size === 0 ? all : all.filter((i) => wanted.has(i.identityId));

  // Lead with the promoted headings and key identifiers, then every other field name
  // that actually appears, so the export reflects real data.
  const detailCache = new Map<string, ReturnType<typeof identityService.getIdentityDetail>>();
  for (const identity of selected) {
    detailCache.set(identity.identityId, identityService.getIdentityDetail(identity.identityId));
  }

  const leading = [
    'identity_id',
    'full_name',
    'family_name',
    'given_names',
    'dob',
    'credit_score',
    'credit_score_source',
    'passport_number',
    'passport_tier',
    'passport_sources',
    'licence_number',
    'licence_tier',
    'licence_sources',
    'document_count',
  ];

  const otherFieldNames: string[] = [];
  for (const identity of selected) {
    const detail = detailCache.get(identity.identityId);
    if (!detail) continue;
    for (const entry of detail.fieldBreakdown) {
      if (!otherFieldNames.includes(entry.name)) otherFieldNames.push(entry.name);
    }
  }

  const header = [...leading, ...otherFieldNames];
  const lines = [header.map(csvEscape).join(',')];

  for (const identity of selected) {
    const detail = detailCache.get(identity.identityId);
    const identifiers = detail?.keyIdentifiers ?? [];
    const passport = identifiers.find((k) => k.kind === 'passport');
    const licence = identifiers.find((k) => k.kind === 'licence');
    const byName = new Map((detail?.fieldBreakdown ?? []).map((f) => [f.name, f.value]));

    const row: unknown[] = [
      identity.identityId,
      identity.fullName,
      identity.familyName,
      identity.givenNames,
      identity.dob,
      detail?.creditScore?.value ?? '',
      detail?.creditScore?.filename ?? '',
      passport?.value ?? '',
      passport?.tier ?? '',
      (passport?.sources ?? []).map((s) => s.filename).join(' | '),
      licence?.value ?? '',
      licence?.tier ?? '',
      (licence?.sources ?? []).map((s) => s.filename).join(' | '),
      identity.documentCount,
      ...otherFieldNames.map((name) => byName.get(name) ?? ''),
    ];
    lines.push(row.map(csvEscape).join(','));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="ocrdocs_identities_${selected.length}_${Date.now()}.csv"`,
  );
  return res.send(lines.join('\n'));
});

/**
 * Queue an existing document for another OCR pass. Useful after the worker's
 * engines change, or to retry a document that failed. Each run produces a new
 * extraction version; prior extractions and any approvals on them are left
 * intact rather than overwritten.
 */
app.post('/api/documents/:id/reprocess', (req: express.Request<{ id: string }>, res) => {
  const document = documentRepo.getById(req.params.id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }

  const active = jobRepo.getByDocument(document.id).find((j) => j.status === 'queued' || j.status === 'processing');
  if (active) {
    return res.status(409).json({
      error: 'A job for this document is already queued or processing.',
      job: active,
    });
  }

  const job = jobRepo.enqueue({ documentId: document.id });
  documentRepo.updateStatus(document.id, 'uploaded');
  return res.status(202).json({
    document: documentRepo.getById(document.id),
    job,
    message: 'Queued for reprocessing. A DGX worker will claim it on its next poll.',
  });
});

// Human review: extracted values are candidates until a reviewer approves
// them. Field rows are returned with their ids so corrections can address a
// specific field; extraction values themselves are never overwritten, the
// reviewer's correction is stored alongside as corrected_value.
app.get('/api/extractions/:id/fields', (req, res) => {
  const extraction = extractionRepo.getExtractionById(req.params.id);
  if (!extraction) {
    return res.status(404).json({ error: 'Extraction not found' });
  }
  return res.json({
    extractionId: extraction.id,
    documentId: extraction.document_id,
    fields: extractionRepo.getFields(extraction.id),
  });
});

// Review queue for malformed critical fields. Reads the existing audit table;
// never mutates fields here (corrections use PATCH /api/fields/:id).
app.get('/api/critical-fields/review', (_req, res) => {
  type Row = {
    fieldId: string;
    fieldName: string;
    reason: string;
    documentId: string;
    fieldValue: string | null;
    correctedValue: string | null;
    approved: number;
  };
  const items = db
    .prepare(
      `
      SELECT a.field_id AS fieldId, a.field_name AS fieldName, a.reason,
             e.document_id AS documentId, f.field_value AS fieldValue,
             f.corrected_value AS correctedValue, f.approved AS approved
      FROM critical_field_audit a
      JOIN fields f ON f.id = a.field_id
      JOIN extractions e ON e.id = f.extraction_id
      WHERE a.verdict = 'invalid'
      ORDER BY a.field_name, a.field_id
    `,
    )
    .all() as Row[];
  return res.json({ count: items.length, items });
});

app.patch('/api/fields/:id', (req: express.Request<{ id: string }>, res) => {
  const field = extractionRepo.getFieldById(req.params.id);
  if (!field) {
    return res.status(404).json({ error: 'Field not found' });
  }

  const body = req.body ?? {};
  if (!('correctedValue' in body)) {
    return res.status(400).json({ error: 'correctedValue is required (use null to clear a correction).' });
  }
  const correctedValue = body.correctedValue === null ? null : String(body.correctedValue);

  const allowedStatuses: ValidationStatus[] = ['valid', 'invalid', 'warning', 'pending'];
  const validationStatus: ValidationStatus = allowedStatuses.includes(body.validationStatus)
    ? body.validationStatus
    : (field.validation_status as ValidationStatus);

  extractionRepo.correctField(field.id, correctedValue, validationStatus);
  return res.json({ field: extractionRepo.getFieldById(field.id) });
});

app.post('/api/fields/:id/approve', (req: express.Request<{ id: string }>, res) => {
  const field = extractionRepo.getFieldById(req.params.id);
  if (!field) {
    return res.status(404).json({ error: 'Field not found' });
  }
  const body = req.body ?? {};
  const approved = body.approved === undefined ? true : Boolean(body.approved);

  // A field with no extracted value and no reviewer correction has nothing to
  // approve â€” approving it would record an approval of nothing.
  const effectiveValue = field.corrected_value ?? field.field_value;
  if (approved && (effectiveValue === null || String(effectiveValue).trim() === '')) {
    return res.status(400).json({
      error: 'Cannot approve an empty field. Supply a correction first.',
    });
  }

  extractionRepo.approveField(field.id, approved);
  return res.json({ field: extractionRepo.getFieldById(field.id) });
});

// DGX worker endpoints (pull model): the worker polls for claimed jobs rather
// than the server pushing to it, so the DGX box needs no inbound network
// exposure. All three require a shared-secret bearer token.
app.get('/api/jobs/claim', requireWorkerAuth, (_req, res) => {
  // Liveness signal for the resilience ladder (ocrFallbackDirector.ts): any
  // claim â€” including the 204 empty-queue response below â€” proves a worker
  // process is polling us right now. Recorded before the work so a worker that
  // polls while the queue is empty still counts as alive.
  lastWorkerPollAtMs = Date.now();
  if (resilienceState) {
    resilienceState = {
      ...resilienceState,
      workerPresent: true,
      workerPollAgeSeconds: 0,
      lastDecisionAtMs: lastWorkerPollAtMs,
    };
  }

  // Expire dead workers' leases before claiming, so a job orphaned by a
  // crashed worker is retried instead of sitting in 'processing' forever.
  const reclaimed = jobRepo.reclaimStale(WORKER_LEASE_SECONDS, MAX_JOB_ATTEMPTS);
  if (reclaimed.requeued.length > 0 || reclaimed.failed.length > 0) {
    console.log(
      `[JOBS] Expired stale leases: ${reclaimed.requeued.length} requeued, ${reclaimed.failed.length} failed after ${MAX_JOB_ATTEMPTS} attempts`,
    );
    for (const job of reclaimed.failed) {
      documentRepo.updateStatus(job.document_id, 'failed');
    }
  }

  const job = jobRepo.dequeue();
  if (!job) {
    return res.status(204).end();
  }
  const document = documentRepo.getById(job.document_id);
  if (!document) {
    jobRepo.markFailed(job.id, 'Associated document record missing');
    return res.status(500).json({ error: 'Document record missing for claimed job' });
  }
  return res.json({
    job,
    document: { id: document.id, filename: document.filename, mimeType: document.mime_type },
  });
});

app.get('/api/jobs/:id/file', requireWorkerAuth, (req: express.Request<{ id: string }>, res) => {
  const job = jobRepo.getById(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const document = documentRepo.getById(job.document_id);
  if (!document) {
    return res.status(404).json({ error: 'Document not found' });
  }
  // Pass root + relative filename rather than a bare absolute path: express's
  // sendFile (via the `send` package) is unreliable with raw Windows absolute
  // paths when no root is given.
  const absolutePath = path.resolve(document.original_path);
  return res.sendFile(path.basename(absolutePath), { root: path.dirname(absolutePath) });
});

app.post('/api/jobs/:id/result', requireWorkerAuth, (req: express.Request<{ id: string }>, res) => {
  try {
    const job = jobRepo.getById(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    // Worker retries are expected on an unreliable network. Once a job is
    // terminal, ingesting the same result again must be a no-op rather than a
    // second extraction/version. A conflicting result on a failed job is
    // rejected so a late worker cannot resurrect it.
    const body = req.body ?? {};
    if (job.status === 'completed' || job.status === 'failed') {
      if (job.status === 'failed' && body.status !== 'FAILED') {
        return res.status(409).json({ error: 'Job already failed; create a new job to retry' });
      }
      const extractions = extractionRepo.getExtractionsByDocument(job.document_id);
      return res.status(200).json({
        ok: true,
        duplicate: true,
        status: job.status,
        document: documentRepo.getById(job.document_id),
        job,
        extraction: extractions.length ? extractionRepo.getFullResult(extractions[0].id) : null,
      });
    }
    if (job.status !== 'processing') {
      return res.status(409).json({ error: `Job is ${job.status}; result can only be submitted while processing` });
    }

    if (body.status === 'FAILED') {
      // A failed document can still carry a usable preview (the worker had the
      // pixels before the pipeline gave up), so the queue can show what failed.
      storeThumbnail(job.document_id, body.thumbnail);
      jobRepo.markFailed(job.id, typeof body.error === 'string' ? body.error : 'DGX worker reported failure');
      documentRepo.updateStatus(job.document_id, 'failed');
      return res.json({ ok: true, status: 'failed' });
    }

    const rawText = typeof body.rawText === 'string' ? body.rawText : '';
    if (!rawText.trim()) {
      jobRepo.markFailed(job.id, 'DGX worker returned empty text');
      documentRepo.updateStatus(job.document_id, 'failed');
      return res.status(400).json({ error: 'rawText is required and must be non-empty' });
    }

    // Node's regex/validation engine is the single source of truth for field
    // matching â€” the Python side's own field guesses (used only to drive its
    // pass loop's early-stop heuristic) are never persisted directly, so the
    // TS and Python field dictionaries can never silently drift apart.
    const capped = capExtractionText(rawText);
    if (capped.truncated) {
      console.warn(`[EXTRACT] Job ${job.id} worker text truncated to ${MAX_EXTRACTION_TEXT_CHARS} chars for matching`);
    }
    storeThumbnail(job.document_id, body.thumbnail);
    const regexResults = extractBankFieldsFromText(capped.text);
    // vlm_v2 workers also send the fields Qwen merged from the Paddle-VL and TrOCR readings; regex validates them.
    const vlmFields = parseVlmFields(body.vlmFields);
    const fields = vlmFields.length
      ? mergeVlmFields(regexResults, vlmFields, toExtractedField)
      : regexResults.map(toExtractedField);
    const extraction = extractionRepo.createExtraction({
      documentId: job.document_id,
      rawText: capped.text,
      extractionVersion: extractionRepo.nextVersionForDocument(job.document_id),
      extractionJson: JSON.stringify({
        engineUsed: typeof body.engineUsed === 'string' ? body.engineUsed.slice(0, 128) : 'dgx-multipass',
        passes: Array.isArray(body.passes) ? body.passes.slice(0, 50) : [],
        pages: Array.isArray(body.pages) ? body.pages.slice(0, 200) : [],
        vlmFieldCount: vlmFields.length,
        documentType: parseDocumentType(body.documentType),
        review: parseReview(body.review),
        textTruncated: capped.truncated,
      }),
    });
    extractionRepo.insertFields(extraction.id, fields);

    jobRepo.markCompleted(job.id);
    documentRepo.updateStatus(job.document_id, 'extracted');

    return res.status(201).json({
      document: documentRepo.getById(job.document_id),
      job: jobRepo.getById(job.id),
      extraction: extractionRepo.getFullResult(extraction.id),
    });
  } catch (err) {
    console.error('Job result ingestion error:', err);
    return res.status(500).json({ error: errorMessage(err) || 'Failed to ingest job result' });
  }
});

// Multer/upload errors (bad mime type, oversized file) land here rather than
// crashing the process or falling through to the SPA catch-all.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!err) {
    return next();
  }
  console.error('Upload middleware error:', err);
  return res.status(400).json({ error: errorMessage(err) || 'Upload failed' });
});

// â€” Resilience ladder executors -------------------------------------------------
// The director (server/services/ocrFallbackDirector.ts) decides WHAT should
// happen and how urgently; these functions do it and report honestly whether it
// worked, because the director's circuit breakers are fed only by real outcomes.
// Each rung is strictly more invasive than the last, and each one is skipped
// cleanly when the host cannot support it rather than pretending to succeed.

function pythonCommand(): string {
  return process.env.OCRDOCS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

/**
 * Interpreter used by local fallback/worker processes. On the GX10 the system
 * python3 lacks pypdfium2/pytesseract; the OCR virtualenvs already present on
 * the host have the full local stack, so prefer them when they exist.
 */
function localOcrPython(): string {
  if (process.env.OCRDOCS_LOCAL_OCR_PYTHON) return process.env.OCRDOCS_LOCAL_OCR_PYTHON;
  if (process.platform !== 'win32') {
    for (const candidate of [
      '/mnt/nvme/ocr_pipeline/venv/bin/python3',
      '/home/nick/ocr-runtime/venv/bin/python3',
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return pythonCommand();
}

function localOcrScriptPath(): string {
  return path.join(process.cwd(), 'scripts', 'local_ocr_fallback.py');
}

function localOcrConfigured(): boolean {
  return process.env.OCRDOCS_LOCAL_FALLBACK_ENABLED !== 'false' && existsSync(localOcrScriptPath());
}

async function runLocalOcrFallback(port: number, maxJobs: number): Promise<boolean> {
  if (!localOcrConfigured()) return false;
  // The script reads DGX_WORKER_TOKEN from the inherited environment rather
  // than argv, so the secret never appears in the process list.
  if (!process.env.DGX_WORKER_TOKEN) return false;
  return runProcess(
    localOcrPython(),
    [
      localOcrScriptPath(),
      '--server',
      `http://127.0.0.1:${port}`,
      '--max-jobs',
      String(Math.max(1, maxJobs)),
    ],
    240_000,
    false,
  );
}

/**
 * Run one external process and resolve to its success, with a hard timeout.
 * Everything here MUST be async spawn, never spawnSync: these commands run on
 * the server's only event loop (a measured LlamaCloud parse took ~77s), and a
 * synchronous wait would freeze every HTTP request for the whole duration.
 */
function runProcess(command: string, args: string[], timeoutMs: number, useShell: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, {
        shell: useShell,
        timeout: timeoutMs,
        stdio: 'ignore',
        env: { ...process.env },
      });
      child.on('close', (code) => resolve(code === 0));
      child.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/** systemd is the preferred rung when it exists: it restarts, supervises, logs. */
async function trySystemdUnit(unit: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  if (await runProcess('systemctl', ['is-active', '--quiet', unit], 5_000, false)) return true;
  return runProcess('systemctl', ['start', unit], 20_000, false);
}

let lastLocalWorkerSpawnAtMs = 0;
// Two minutes: if the spawn succeeded, the worker appears as a poll within a
// cycle or two; if it did not, we must not fork a new process every 30 seconds.
const LOCAL_WORKER_SPAWN_COOLDOWN_MS = 120_000;

/**
 * Rung 2, in order of preference:
 *   1. the full worker service (GPU engines, whatever the host still has);
 *   2. one lite instance (Tesseract-only, memory-light, keeps the queue moving);
 *   3. a detached local worker from this checkout â€” the case where the host's
 *      unit files were removed entirely by a reimage/package change but the
 *      code and Python runtime are still present.
 */
async function ensureWorkerAlive(port: number): Promise<boolean> {
  if (await trySystemdUnit('ocrdocs-worker.service')) return true;
  if (await trySystemdUnit('ocrdocs-worker-lite@1.service')) return true;
  if (process.env.OCRDOCS_LOCAL_WORKER_ENABLED === 'false') return false;
  const script = path.join(process.cwd(), 'scripts', 'dgx_worker.py');
  if (!existsSync(script)) return false;
  const now = Date.now();
  if (now - lastLocalWorkerSpawnAtMs < LOCAL_WORKER_SPAWN_COOLDOWN_MS) return false;
  lastLocalWorkerSpawnAtMs = now;
  try {
    const child = spawn(localOcrPython(), [script], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OCRDOCS_SERVER_URL: process.env.OCRDOCS_SERVER_URL || `http://127.0.0.1:${port}`,
        // The worker itself supports several candidate servers, so a host
        // rename/rebind still lets it find this server on the next try.
        OCRDOCS_SERVER_URLS: process.env.OCRDOCS_SERVER_URLS || `http://127.0.0.1:${port},http://ocr.local:${port}`,
      },
    });
    child.unref();
    console.warn(`[RESILIENCE] spawned detached local worker (pid ${child.pid ?? '?'})`);
    return true;
  } catch (err) {
    console.error('[RESILIENCE] detached local worker spawn failed:', err);
    return false;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Rung 3 config: cloud OCR. "Configured" means the pieces really exist â€” an
 * explicit command template, or the shipped LlamaCloud bridge plus a key and
 * `OCRDOCS_LLAMAPARSE=full`. A cloud rung that is "enabled" but cannot actually
 * run would just burn the ladder's attempt budget, so it reports itself off.
 */
function cloudRescueCommand(): { configured: boolean; command: string } {
  const explicit = process.env.OCRDOCS_CLOUD_RESCUE_CMD;
  if (explicit) return { configured: true, command: explicit };
  const hasKey = Boolean(process.env.LLAMA_CLOUD_API_KEY);
  if (!hasKey || process.env.OCRDOCS_LLAMAPARSE !== 'full') return { configured: false, command: '' };
  const bridge = path.join(process.cwd(), 'scripts', 'cloud_rescue.py');
  if (!existsSync(bridge)) return { configured: false, command: '' };
  return {
    configured: true,
    command: `${pythonCommand()} ${shellQuote(bridge)} --job {job} --file {file} --server {server} --token {token}`,
  };
}

/** Rung 3: one cloud attempt for one job. The bridge posts the result back. */
async function runCloudRescue(action: DirectorAction, port: number): Promise<boolean> {
  const { configured, command } = cloudRescueCommand();
  if (!configured || !action.jobId || !action.documentId) return false;
  const document = documentRepo.getById(action.documentId);
  if (!document || !existsSync(document.original_path)) return false;
  const resolved = command
    .replace(/\{job\}/g, shellQuote(action.jobId))
    .replace(/\{file\}/g, shellQuote(path.resolve(document.original_path)))
    .replace(/\{server\}/g, shellQuote(`http://127.0.0.1:${port}`))
    .replace(/\{token\}/g, shellQuote(process.env.DGX_WORKER_TOKEN || ''));
  // A cloud parse is measured in minutes (~77s for agentic_plus), so this must
  // never be a synchronous wait on the event loop â€” the ladder cycle itself
  // awaits this promise, and its re-entrance guard keeps cycles from stacking.
  const ok = await runProcess(resolved, [], 900_000, true);
  if (ok) {
    console.log(`[RESILIENCE] cloud rescue completed for job ${action.jobId}`);
  } else {
    console.error(`[RESILIENCE] cloud rescue failed for job ${action.jobId}`);
  }
  return ok;
}

async function applyRescueAction(
  action: DirectorAction,
  port: number,
  maxJobsPerCycle: number = 1,
): Promise<boolean> {
  if (action.kind === 'ensure-worker') return ensureWorkerAlive(port);
  if (action.kind === 'local-ocr') return runLocalOcrFallback(port, maxJobsPerCycle);
  if (action.kind === 'cloud-rescue') return runCloudRescue(action, port);
  if (action.kind === 'mark-review' && action.jobId && action.documentId) {
    // The end of the ladder is a visible, reviewable state â€” never a silent
    // deletion and never an endless queue. The original file stays on disk, so
    // a future worker can still reprocess it.
    jobRepo.markFailed(action.jobId, `Parked for review by the resilience ladder: ${action.reason}`);
    documentRepo.updateStatus(action.documentId, 'needs_review');
    console.warn(`[RESILIENCE] job ${action.jobId} -> needs_review (${action.reason})`);
    return true;
  }
  return false;
}

/**
 * Start Express server with validated environment, port-collision diagnostics,
 * and graceful SIGINT/SIGTERM shutdown (Stage 6 lifecycle contract).
 */
async function startServer(options?: {
  envSource?: NodeJS.ProcessEnv;
  exitFn?: (code: number) => void;
}): Promise<{ config: LoadedEnvConfig; httpServer: import('http').Server }> {
  const exitFn = options?.exitFn ?? ((code: number) => process.exit(code));
  const envSource = options?.envSource ?? process.env;

  let config: LoadedEnvConfig;
  try {
    config = loadAndValidateEnv(envSource);
  } catch (err) {
    if (err instanceof EnvValidationError) {
      console.error(`[OCRD] ${err.message}`);
      exitFn(err.exitCode);
      throw err;
    }
    throw err;
  }

  const { createServer: createHttpServer } = await import('http');
  const httpServer = createHttpServer(app);

  if (config.nodeEnv !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    // Express 5 (path-to-regexp v8) rejects a bare "*" wildcard route at
    // registration time -- "Missing parameter name at index 1: *" -- which
    // means production mode could never actually start a server; it threw
    // before the first request. "/*splat" is the Express 5 equivalent
    // (named wildcard, matches all remaining path segments).
    app.get('/*splat', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (process.env.OCRDOCS_PURGE_UNVERIFIED === 'true') {
    const r = importService.purgeUnverified();
    console.log(
      `[OCRD] purge-unverified: checked ${r.checked} imported document(s), flagged ${r.purged} for review, re-queued ${r.requeued}`,
    );
  }

  // 24/7 drain: every OCRDOCS_QUEUE_POLL_SECONDS, clean + import whatever sits in the queued root.
  let queueTimer: NodeJS.Timeout | undefined;
  if (process.env.OCRDOCS_QUEUE_WATCH === 'true') {
    let draining = false;
    const pollMs = (Number(process.env.OCRDOCS_QUEUE_POLL_SECONDS) || 30) * 1000;
    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        const id = importService.stageQueuedRoot();
        if (!id) return;
        const run = await importService.runPreParse(id);
        if (!run.ok) {
          importService.failImport(id, run.stderr, run.code);
          console.error(`[OCRD] queue import ${id} failed: ${run.stderr.slice(0, 500)}`);
          return;
        }
        const { jobIds } = await importService.finalize(id);
        console.log(`[OCRD] queue import ${id}: ${jobIds.length} job(s) enqueued`);
      } catch (err) {
        console.error('[OCRD] queue drain error:', err);
      } finally {
        draining = false;
      }
    };
    queueTimer = setInterval(drain, pollMs);
    queueTimer.unref();
  }

  // â€” Resilience ladder runtime ------------------------------------------------
  // One unref'd interval: it must never keep the process alive on its own (the
  // test suite imports this module directly), and a slow cycle must never
  // overlap itself. All decisions come from ocrFallbackDirector; all effects
  // come from applyRescueAction.
  let resilienceTimer: NodeJS.Timeout | undefined;
  let resilienceRunning = false;
  const resilienceConfig = directorConfigFromEnv();
  if (resilienceConfig.enabled) {
    const director = createOcrFallbackDirector(resilienceConfig);
    // Publish the initial director state immediately so /api/health never has
    // a 30s null-resilience warm-up window after a server restart. Worker
    // polls update workerPresent in /api/jobs/claim until the first cycle runs.
    resilienceState = director.state();
    const runCycle = async () => {
      if (resilienceRunning) return;
      resilienceRunning = true;
      try {
        const now = Date.now();
        const queued = jobRepo.listQueuedWithAge();
        const actions = director.decide({
          now,
          workerPollAgeSeconds: lastWorkerPollAtMs === null ? null : (now - lastWorkerPollAtMs) / 1000,
          queuedJobs: queued.map((row) => ({
            id: row.id,
            documentId: row.document_id,
            ageSeconds: Math.max(0, Number(row.age_seconds) || 0),
            attempts: Number((row as { attempts?: number }).attempts) || 0,
          })),
          cloudConfigured: cloudRescueCommand().configured,
          localConfigured: localOcrConfigured(),
        });
        // Executors are async (they must not block the event loop), so the
        // outcome MUST be awaited: a bare Promise is truthy and would make the
        // director record every rung as a success, permanently hiding failures
        // from the circuit breakers. Sequential await also keeps one cycle's
        // actions from running concurrently with each other.
        for (const action of actions) {
          director.recordOutcome(
            action.kind,
            await applyRescueAction(action, config.port, resilienceConfig.maxJobsPerCycle),
          );
        }
      } catch (err) {
        console.error('[RESILIENCE] cycle failed:', err);
      } finally {
        resilienceState = director.state();
        resilienceRunning = false;
      }
    };
    const pollMs = Math.max(5, Number(process.env.OCRDOCS_RESCUE_POLL_SECONDS) || 30) * 1000;
    resilienceTimer = setInterval(runCycle, pollMs);
    resilienceTimer.unref();
    let lastLocalKickAtMs = 0;
    scheduleLocalFallbackSoon = () => {
      if (!localOcrConfigured()) return;
      const now = Date.now();
      if (now - lastLocalKickAtMs < 8_000) return;
      lastLocalKickAtMs = now;
      const timer = setTimeout(async () => {
        const pollAge = lastWorkerPollAtMs === null ? null : (Date.now() - lastWorkerPollAtMs) / 1000;
        if (pollAge !== null && pollAge <= Math.min(resilienceConfig.workerSilenceSeconds, 15)) return;
        if (jobRepo.listQueuedWithAge().length === 0) return;
        const ok = await runLocalOcrFallback(config.port, 1);
        if (ok) console.log('[RESILIENCE] local OCR fallback resolved a queued job');
      }, 4_000);
      timer.unref();
    };
    console.log(
      `[RESILIENCE] ladder armed: worker silence ${resilienceConfig.workerSilenceSeconds}s, local after ` +
        `${resilienceConfig.localAfterSeconds}s, cloud after ${resilienceConfig.cloudAfterSeconds}s, review after ` +
        `${resilienceConfig.reviewAfterSeconds}s, poll ${pollMs / 1000}s`,
    );
  }

  const shutdownManager = createShutdownManager(
    httpServer,
    {
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      drainSockets: true,
      onShutdown: async () => {
        if (queueTimer) clearInterval(queueTimer);
        if (resilienceTimer) clearInterval(resilienceTimer);
        scheduleLocalFallbackSoon = null;
        closeDb();
      },
    },
    { exitFn },
  );
  shutdownManager.install();

  try {
    await listenAsync(httpServer, config.port, config.host);
  } catch (err) {
    const listenErr = err as NodeJS.ErrnoException;
    const message = formatListenError(listenErr, config.port, config.host);
    console.error(message);
    shutdownManager.uninstall();
    exitFn(1);
    throw Object.assign(new Error(message), {
      code: listenErr.code || 'LISTEN_ERROR',
      exitCode: 1,
    });
  }

  console.log(`[OCRD] High-Throughput Server running on ${config.host}:${config.port} (env=${config.nodeEnv})`);

  return { config, httpServer };
}

export {
  app,
  startServer,
  loadAndValidateEnv,
  EnvValidationError,
  formatListenError,
  listenAsync,
  createShutdownManager,
  closeDb,
};

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    const code =
      err instanceof EnvValidationError ? err.exitCode : typeof err?.exitCode === 'number' ? err.exitCode : 1;
    if (!process.exitCode) {
      process.exit(code);
    }
  });
}
