/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Server-persisted normalized bounding boxes for key identifier values on their
 * source document image (see migration 003_identifier_bboxes).
 *
 * Boxes are expressed in 0..1 fractions of the image the identifier panel shows
 * (`/api/documents/:id/preview`): `{ x, y, w, h }` where `(x, y)` is the
 * top-left corner. The UI uses a box as the default crop region in the
 * Compare/crop view; a reviewer's own crop override lives in localStorage and
 * takes precedence.
 */

import type { Database as DatabaseType } from 'better-sqlite3';

export interface NormalizedBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface IdentifierBBox extends NormalizedBBox {
  /** Which generator produced the box, e.g. 'auto-tesseract' or 'auto-vlm'. */
  source: string;
  /** Optional average OCR confidence (0..100) for the matched words. */
  confidence: number | null;
}

export interface IdentifierBboxService {
  lookup(documentId: string, identifierKind: string, canonicalValue: string): IdentifierBBox | null;
  count(): number;
}

const EPS = 0.0005;

/**
 * Validate a normalized bbox. Returns null for non-numeric, non-positive size,
 * negative origin or regions extending past the image; tiny rounding overflow is
 * trimmed to the image edge.
 */
export function sanitizeIdentifierBBox(raw: unknown): NormalizedBBox | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const nums = ['x', 'y', 'w', 'h'].map((k) => r[k]);
  if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const [x, y, w, h] = nums as number[];
  if (w <= 0 || h <= 0 || w > 1 + EPS || h > 1 + EPS) return null;
  if (x < -EPS || y < -EPS || x + w > 1 + EPS || y + h > 1 + EPS) return null;
  const nx = Math.min(1, Math.max(0, x));
  const ny = Math.min(1, Math.max(0, y));
  const nw = Math.min(1 - nx, w);
  const nh = Math.min(1 - ny, h);
  if (nw <= 0 || nh <= 0) return null;
  return { x: nx, y: ny, w: nw, h: nh };
}

interface BboxRow {
  x: number;
  y: number;
  w: number;
  h: number;
  source: string | null;
  confidence: number | null;
}

export function createIdentifierBboxService(db: DatabaseType): IdentifierBboxService {
  const stmtLookup = db.prepare(
    `SELECT x, y, w, h, source, confidence
       FROM identifier_bboxes
      WHERE document_id = ? AND identifier_kind = ? AND canonical_value = ?`,
  );
  const stmtCount = db.prepare('SELECT COUNT(*) AS n FROM identifier_bboxes');

  return {
    lookup(documentId: string, identifierKind: string, canonicalValue: string): IdentifierBBox | null {
      if (!documentId || !identifierKind || !canonicalValue) return null;
      try {
        const row = stmtLookup.get(
          documentId,
          identifierKind,
          canonicalValue.toUpperCase(),
        ) as BboxRow | undefined;
        if (!row) return null;
        const box = sanitizeIdentifierBBox(row);
        if (!box) return null;
        const confidence =
          typeof row.confidence === 'number' && Number.isFinite(row.confidence) ? row.confidence : null;
        return { ...box, source: row.source || 'auto', confidence };
      } catch {
        // Table missing (old test DB) must never break identity rendering.
        return null;
      }
    },
    count(): number {
      try {
        const row = stmtCount.get() as { n: number } | undefined;
        return row ? row.n : 0;
      } catch {
        return 0;
      }
    },
  };
}
