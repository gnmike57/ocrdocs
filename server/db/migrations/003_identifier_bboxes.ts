/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Server-persisted normalized bounding boxes for key identifier values on their
 * source document images.
 *
 * `identifier_bboxes` stores a 0..1 normalized region (`x`, `y`, `w`, `h`)
 * relative to the source page image the identifier panel shows
 * (`/api/documents/:id/preview`). Populated automatically by
 * `scripts/auto_identifier_bboxes.py` (OCR word-box matching, with an optional
 * local-VLM fallback) and exposed on each `KeyIdentifier.sources[]` entry so the
 * Compare/crop view can open on the identifier's actual position. Client-side
 * crop edits still override the server default.
 *
 * Uses CREATE TABLE IF NOT EXISTS so it is safe to run on every boot.
 */

import type { Database as DatabaseType } from 'better-sqlite3';

export function runMigrations(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identifier_bboxes (
      document_id      TEXT NOT NULL,
      identifier_kind  TEXT NOT NULL,
      canonical_value  TEXT NOT NULL,
      x                REAL NOT NULL,
      y                REAL NOT NULL,
      w                REAL NOT NULL,
      h                REAL NOT NULL,
      source           TEXT NOT NULL DEFAULT 'auto',
      confidence       REAL,
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (document_id, identifier_kind, canonical_value)
    );

    CREATE INDEX IF NOT EXISTS idx_identifier_bboxes_doc
      ON identifier_bboxes(document_id);
  `);
}
