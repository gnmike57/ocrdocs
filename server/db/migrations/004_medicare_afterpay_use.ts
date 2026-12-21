/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tracked Afterpay Use — persistent per-patient usage marks for the Medicare tab.
 *
 * A mark snapshots the displayed Medicare number, full name, DOB, expiry and
 * optional address so the history stays readable even if the source index is
 * later re-imported. Patient rows are re-created on index sync, so there is
 * deliberately no foreign key here.
 *
 * Uses CREATE TABLE IF NOT EXISTS so it is safe to run on every boot.
 */

import type { Database as DatabaseType } from 'better-sqlite3';

export function runMigrations(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS medicare_afterpay_use (
      patient_id       TEXT PRIMARY KEY,
      medicare_number  TEXT NOT NULL DEFAULT '',
      full_name        TEXT NOT NULL DEFAULT '',
      dob_iso          TEXT NOT NULL DEFAULT '',
      expiry_best_date TEXT NOT NULL DEFAULT '',
      address_full     TEXT NOT NULL DEFAULT '',
      suburb           TEXT NOT NULL DEFAULT '',
      state            TEXT NOT NULL DEFAULT '',
      postcode         TEXT NOT NULL DEFAULT '',
      used_at          TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_medicare_afterpay_used_at
      ON medicare_afterpay_use(used_at);
    CREATE INDEX IF NOT EXISTS idx_medicare_afterpay_medicare_number
      ON medicare_afterpay_use(medicare_number);
  `);
}
