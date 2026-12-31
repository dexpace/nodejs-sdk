// SPDX-License-Identifier: MIT
// packages/core/src/auth/token-provider-error.ts

/**
 * Side table marking object/function throwables raised by a caller-supplied `TokenProvider` so an
 * enclosing retry step treats them as terminal rather than retrying the whole token fetch a second
 * time (issue #184).
 *
 * A `WeakSet` rather than a wrapper error or a property written onto the throwable:
 * - **Unwrapped identity (`AUTH-11`).** Callers catch the exact throwable the provider raised
 *   (`===`), with its class, message, and `cause` chain untouched.
 * - **Non-mutating.** Works on `Object.freeze()`'d or non-extensible errors without throwing, and
 *   leaves own properties and JSON serialization unchanged.
 * - **Leak-free and read-idempotent.** Entries vanish when the error is garbage-collected, and
 *   keeping the mark rather than consuming it on read lets concurrent callers coalesced onto one
 *   single-flight fetch (`AUTH-34`) and nested retry layers all observe the same classification.
 *
 * Zero imports: this module is a leaf that both `auth/bearer-cache.ts` (writer) and
 * `retry/classify.ts` (reader) import without introducing an import cycle (`verify:import-cycles`).
 */
const tokenProviderFailures = new WeakSet<object>();

/**
 * The subset of throwables a `WeakSet` can hold. Objects and functions qualify; primitives (and
 * registered symbols) cannot be held and are already non-retryable in `retry/classify.ts`.
 */
function weakKey(value: unknown): object | undefined {
  if (typeof value === 'function') return value;
  return typeof value === 'object' && value !== null ? value : undefined;
}

/**
 * Marks `error` as having originated from a `TokenProvider` failure. Primitives are ignored
 * silently because the retry classifier already treats every primitive as non-retryable.
 *
 * @param error - whatever a `TokenProvider` threw or rejected with.
 *
 * @internal
 */
export function markTokenProviderFailure(error: unknown): void {
  const key = weakKey(error);
  if (key !== undefined) tokenProviderFailures.add(key);
}

/**
 * Whether `error` was marked as originating from a `TokenProvider` failure.
 *
 * @param error - a throwable (or link in its `cause` chain) under retry classification.
 * @returns `true` when `error` was thrown or rejected by a `TokenProvider`.
 *
 * @internal
 */
export function isTokenProviderFailure(error: unknown): boolean {
  const key = weakKey(error);
  return key !== undefined && tokenProviderFailures.has(key);
}
