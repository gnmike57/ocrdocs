/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Narrowing helpers for caught values. A `catch` clause binds `unknown` under
 * strict mode, so callers must narrow before reading a message or the name of
 * the DOMException that `fetch` rejects with when a request is aborted.
 */

/** The message of a thrown value, or its string form when it is not an Error. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True for the AbortError `fetch` rejects with when a request is cancelled. */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}
