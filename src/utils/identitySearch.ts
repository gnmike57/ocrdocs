/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * The identity search matches ANY detail featured anywhere on a person's
 * profile, not just the name. The server composes one lowercase `searchText`
 * per identity (name, DOB, every extracted field value, document filenames),
 * and the query is split into tokens: every token must appear somewhere, so
 * "melbourne 038608335" finds the Melbourne person with that licence number
 * while an empty query matches everything.
 */

import type { IdentitySummary } from '../types';

/** One lowercase haystack per identity, from the server (`searchText`). */
function haystackFor(identity: IdentitySummary): string {
  if (identity.searchText) return identity.searchText;
  // Fallback for summaries composed before searchText existed: still match
  // on the name and DOB the list always carries.
  return `${identity.fullName} ${identity.dob}`.toLowerCase();
}

/** True when every whitespace-separated query token occurs in the identity's details. */
export function matchesIdentitySearch(identity: IdentitySummary, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = haystackFor(identity);
  return tokens.every((token) => haystack.includes(token));
}
