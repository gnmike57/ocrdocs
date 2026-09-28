/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * File upload middleware using multer disk storage.
 * Stores files under STORAGE_ROOT (default: storage/private).
 *
 * The accept list here is reconciled line-by-line with the OCR engine's actual
 * dispatch in scripts/ocr_spark_engine.py (process_single_file_for_pass).
 * A file is accepted when its MIME type OR its extension is supported, so a
 * client that sends e.g. .docx as application/octet-stream is not dropped.
 * Office binaries (.doc/.xls/.xlsx/.ppt/.pptx) are intentionally excluded -- the
 * engine has no branch for them and would fail-fast NOOCR on pass 1; rejecting
 * them here gives a clear message instead of a doomed queued job.
 */

import multer from 'multer';
import { existsSync, mkdirSync } from 'fs';
import { resolve, extname, join } from 'path';
import type { Request } from 'express';
import type { RequestHandler } from 'express';

const STORAGE_ROOT = resolve(
  process.env.STORAGE_ROOT || 'storage/private',
);

/** MIME types accepted by the OCR engine's file-type dispatch. */
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/tiff',
  'image/bmp',
  'image/webp',
  'image/x-tiff',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/rtf',
  'text/rtf',
  'application/xml',
  'text/xml',
  'text/plain',
  'application/json',
]);

/**
 * Extensions the OCR engine actually parses in
 * scripts/ocr_spark_engine.py::process_single_file_for_pass
 * (`.final` is an internal raw-text interchange format, not a user upload).
 */
const SUPPORTED_EXTENSIONS = new Set([
  'pdf', 'jpg', 'jpeg', 'png', 'bmp', 'tiff', 'tif', 'webp',
  'docx', 'rtf', 'xml', 'txt', 'json',
]);

const DEFAULT_FILE_SIZE_LIMIT = 50 * 1024 * 1024; // 50 MB

function ensureStorageDir(): void {
  if (!existsSync(STORAGE_ROOT)) {
    mkdirSync(STORAGE_ROOT, { recursive: true });
  }
}

/**
 * Generate a unique filename: <timestamp>-<random>.<ext>
 */
function generateFilename(
  _req: Request,
  file: Express.Multer.File,
  cb: (error: Error | null, filename: string) => void,
): void {
  const ext = extname(file.originalname).toLowerCase() || '.bin';
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  cb(null, `${unique}${ext}`);
}

const storage = multer.diskStorage({
  destination: (
    _req: Request,
    _file: Express.Multer.File,
    cb: (error: Error | null, destination: string) => void,
  ) => {
    ensureStorageDir();
    cb(null, STORAGE_ROOT);
  },
  filename: generateFilename,
});

/**
 * File filter — accept when MIME OR extension is supported; reject everything
 * else (notably legacy Office binaries) with an actionable message.
 */
function fileFilter(
  _req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback,
): void {
  const ext = extname(file.originalname).toLowerCase().replace(/^\./, '') || '';
  const byMime = ALLOWED_MIME_TYPES.has(file.mimetype);
  const byExt = ext ? SUPPORTED_EXTENSIONS.has(ext) : false;

  if (byMime || byExt) {
    cb(null, true);
  } else {
    cb(
      new Error(
        `Unsupported file type: ${file.mimetype || 'unknown'} (.${ext || '???'}). ` +
          'Accepted: PDF, PNG, JPEG, TIFF, BMP, WEBP, DOCX, RTF, XML, TXT, JSON. ' +
          'Office binaries (.doc/.xls/.xlsx/.ppt/.pptx) are not supported -- convert to PDF or DOCX.',
      ),
    );
  }
}

/**
 * Configured multer middleware. Single-file upload via form field "file".
 */
export const upload = multer({
  storage,
  fileFilter,
  // Same UTF-8 filename handling as bulkUpload below (live data held a
  // Chinese filename stored as latin1 mojibake).
  defParamCharset: 'utf8',
  limits: {
    fileSize: DEFAULT_FILE_SIZE_LIMIT,
  },
});

/**
 * Permissive intake filter for the BULK routes (`/api/documents/batch`,
 * `/api/imports`) and for `upload.array`.
 *
 * `fileFilter` above rejects an unsupported file by calling back with an Error.
 * For a single-document upload that is exactly right: the one file the user
 * chose is unsupported, so a 400 with an actionable message is the honest
 * answer. For a bulk upload it is wrong, because multer treats a fileFilter
 * error as a *request* failure and aborts the whole multipart body -- so one
 * `.xls` sitting in an otherwise-valid 400-file folder would destroy the entire
 * batch and none of the other documents would ever be read. It also made the
 * batch importer's own quarantine stage (`isAccepted` ->
 * `<import>.quarantine/unsupported` + intake.jsonl) unreachable, because no
 * request could ever carry an unsupported file to it.
 *
 * So the bulk routes accept anything that fits the size cap and let
 * importService make the keep/quarantine decision per file, which is where
 * evidence-preserving behaviour was designed to live. Unsupported bytes are
 * copied to the private quarantine with a ledger record, not silently dropped,
 * and they are never enqueued as OCR jobs (`isAccepted` still gates that).
 *
 * Still rejected here (before any disk write): a filename whose extension is a
 * known legacy Office binary. The engine has no branch for those at all, so
 * quarantining 400 of them per batch would only fill the disk with bytes that
 * can never be OCR'd; the caller gets the same clear message as the single
 * route, and the rest of the batch is unaffected because multer skips
 * (rather than aborts on) a `cb(null, false)` file.
 */
export const LEGACY_OFFICE_EXTENSIONS = new Set([
  'doc', 'xls', 'xlsx', 'ppt', 'pptx',
]);

export function isLegacyOfficeBinary(originalname: string): boolean {
  const ext = extname(originalname).toLowerCase().replace(/^\./, '') || '';
  return LEGACY_OFFICE_EXTENSIONS.has(ext);
}

/** Names of the parts `bulkUpload` skipped, so routes can report them. */
export function skippedUploads(req: Request): string[] {
  return (req as Request & { skippedUploads?: string[] }).skippedUploads ?? [];
}

function bulkFileFilter(
  req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback,
): void {
  if (isLegacyOfficeBinary(file.originalname)) {
    const r = req as Request & { skippedUploads?: string[] };
    (r.skippedUploads ??= []).push(file.originalname);
    // cb(null, false) = skip this part, keep parsing the rest of the batch.
    cb(null, false);
    return;
  }
  cb(null, true);
}

/**
 * Configured multer middleware for bulk intake. Same disk storage and same
 * per-file size cap as `upload`, but a filter that cannot abort a batch.
 */
export const bulkUpload = (maxFiles: number): RequestHandler =>
  multer({
    storage,
    fileFilter: bulkFileFilter,
    // Browsers send UTF-8 filenames; multer's latin1 default turns "Zoë.pdf"
    // into mojibake, which then breaks the basename pairing with `paths`.
    defParamCharset: 'utf8',
    limits: {
      fileSize: DEFAULT_FILE_SIZE_LIMIT,
      files: maxFiles,
    },
  }).array('files', maxFiles);

/**
 * Resolve the absolute path to a stored file by its relative filename.
 */
export function getFilePath(filename: string): string {
  return join(STORAGE_ROOT, filename);
}

/**
 * The same accept/reject decision used by `upload` (multer). Reused by the
 * batch-import service (server/services/importService.ts) so there is one
 * source of truth for which file types are OCR-able.
 */
export { fileFilter as uploadFilter };

export { STORAGE_ROOT, ALLOWED_MIME_TYPES, SUPPORTED_EXTENSIONS, DEFAULT_FILE_SIZE_LIMIT };
