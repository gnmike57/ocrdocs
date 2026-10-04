/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reviewer "done" marks for identities, kept as a small JSON sidecar next to
 * the database (the same pattern as the headshots and rear-licence roots).
 *
 * The identity grouping itself is derived live from the fields table and has
 * no home for reviewer state, so a person marked done is recorded by their
 * canonical profile id here. Reads resolve a whole mergedIdentityIds list, so
 * a profile reached through a merged-away exact id still reports done.
 */

import fs from "node:fs";
import path from "node:path";

export interface IdentityReviewEntry {
  done: boolean;
  /** ISO timestamp of when the mark was made, for auditing. */
  doneAt: string | null;
}

export interface IdentityReviewService {
  /** True when ANY of the given ids (canonical root or merged aliases) is marked done. */
  isDoneFor(identityIds: string[]): boolean;
  /** Persist the mark. Writing is idempotent and small; no locking needed. */
  markDone(identityId: string, done: boolean): void;
  /** How many ids currently carry a done mark. */
  doneCount(): number;
}

export function createIdentityReviewService(filePath: string): IdentityReviewService {
  // Mtime-cached read, mirroring rearLicenceService: an externally edited
  // sidecar is picked up on the next read instead of being shadowed forever.
  let cache: { mtimeMs: number; states: Map<string, IdentityReviewEntry> } | null = null;

  function load(): { mtimeMs: number; states: Map<string, IdentityReviewEntry> } {
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      mtimeMs = -1;
    }
    if (cache && cache.mtimeMs === mtimeMs) return cache;

    const states = new Map<string, IdentityReviewEntry>();
    if (mtimeMs >= 0) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (!id) continue;
            const entry = value as { done?: unknown; doneAt?: unknown };
            states.set(id, {
              done: entry.done === true,
              doneAt: typeof entry.doneAt === "string" ? entry.doneAt : null,
            });
          }
        }
      } catch {
        // A corrupt or half-written sidecar must not break the identities API:
        // report nothing marked until the next write replaces the file.
      }
    }
    cache = { mtimeMs, states };
    return cache;
  }

  function persist(states: Map<string, IdentityReviewEntry>): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload: Record<string, IdentityReviewEntry> = {};
    for (const [id, entry] of states) payload[id] = entry;
    fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
    cache = { mtimeMs: fs.statSync(filePath).mtimeMs, states };
  }

  return {
    isDoneFor(identityIds: string[]): boolean {
      const { states } = load();
      return identityIds.some((id) => states.get(id)?.done === true);
    },

    markDone(identityId: string, done: boolean): void {
      if (!identityId) return;
      const { states } = load();
      if (done) {
        states.set(identityId, { done: true, doneAt: new Date().toISOString() });
      } else {
        states.delete(identityId);
      }
      persist(states);
    },

    doneCount(): number {
      let count = 0;
      for (const entry of load().states.values()) if (entry.done) count += 1;
      return count;
    },
  };
}
