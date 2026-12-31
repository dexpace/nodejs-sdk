// SPDX-License-Identifier: MIT
// packages/core/src/redirect/settings.ts
import {hasForbiddenNameByte} from '../http/ascii-validation.js';
import type {Method} from '../http/method.js';
import type {Response} from '../http/response.js';
import {invariant} from '../invariant.js';
import {DEFAULT_ALLOWED_METHODS} from './codes.js';
import {NEVER_FORWARD_CROSS_ORIGIN} from './cross-origin.js';

/**
 * REDIR-20's read-only condition snapshot. Allocated for EVERY recognized 3xx -- including one carrying
 * no usable `Location` -- and never on the non-redirect fast path (REDIR-21).
 *
 * `visited` is insertion-ordered and includes the current request's URI.
 *
 * @public
 */
export interface RedirectCondition {
  /** The 3xx response being judged. Open; the predicate MUST NOT consume or close its body. */
  readonly response: Response;
  /** How many hops this call has already followed, before the one under consideration. */
  readonly redirectsFollowed: number;
  /** Every URI seen on this call, insertion-ordered, including the current request's (REDIR-19). */
  readonly visited: ReadonlySet<string>;
}

/**
 * REDIR-20: fully overrides the built-in code/method eligibility decision. It does NOT override the
 * wire-safety mechanics that follow it -- credential stripping, the downgrade guard, body replayability,
 * loop and hop-cap detection -- see `decide.ts`'s note on the scope of that override.
 *
 * @public
 */
export type RedirectPredicate = (
  condition: Readonly<RedirectCondition>,
) => boolean;

/**
 * Redirect policy. Every field is optional at the construction surface -- the internal
 * `redirectSettings()` factory takes a `Partial` -- so a zero-config call yields the spec defaults and a
 * caller can override one field without restating the rest. `redirectStep()` and `standardResilience()`
 * both accept that same `Partial<RedirectSettings>`.
 *
 * The factory is named in plain prose rather than as a TSDoc link: it is internal and absent from the
 * package barrel, so a link to it cannot resolve from a published declaration.
 *
 * @public
 */
export interface RedirectSettings {
  /** REDIR-17: a non-negative integer, default 3. `0` disables following, with no special branch anywhere downstream. */
  readonly maxHops: number;
  /** REDIR-3/REDIR-4: default `{GET, HEAD}`; stored as a defensive copy (REDIR-26). */
  readonly allowedMethods: ReadonlySet<Method>;
  /** REDIR-5: 303 is not followed unless this is opted in. */
  readonly allow303: boolean;
  /** REDIR-15: permits an HTTPS-to-HTTP hop, which is then surfaced observably by the step. */
  readonly allowSchemeDowngrade: boolean;
  /** REDIR-27: the response header the target is read from, default `Location`. Stored trimmed. */
  readonly locationHeader: string;
  /** REDIR-20: replaces the built-in code/method eligibility decision when present. */
  readonly predicate?: RedirectPredicate | undefined;
  /**
   * Additional header names permitted to cross origin boundaries on redirect re-issues, matched
   * case-insensitively. Extends the built-in known-safe allow-list (`accept`, `accept-encoding`,
   * `accept-language`, `cache-control`, `content-encoding`, `content-language`, `content-length`,
   * `content-type`, `if-match`, `if-modified-since`, `if-none-match`, `if-range`,
   * `if-unmodified-since`, `pragma`, `range`, `traceparent`, `tracestate`, `user-agent`,
   * `x-request-id`).
   *
   * Entries are validated, trimmed, lower-cased, deduplicated, and stored as a frozen defensive
   * copy (REDIR-26). Sensitive authentication headers (`authorization`, `cookie`,
   * `proxy-authorization`) and the internal cross-origin marker are rejected and can never be
   * forwarded across origins.
   */
  readonly crossOriginHeaders?: readonly string[] | undefined;
}

/**
 * The spec defaults, frozen.
 *
 * @internal
 */
export const DEFAULT_REDIRECT_SETTINGS: RedirectSettings = Object.freeze({
  maxHops: 3,
  allowedMethods: DEFAULT_ALLOWED_METHODS,
  allow303: false,
  allowSchemeDowngrade: false,
  locationHeader: 'Location',
});

/** Validates, normalizes, deduplicates, and freezes caller-supplied cross-origin header names. */
function normalizeCrossOriginHeaders(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    invariant(
      trimmed.length > 0 && !hasForbiddenNameByte(trimmed),
      `redirect crossOriginHeaders entries must be valid header names, got '${entry}'`,
    );
    const lower = trimmed.toLowerCase();
    invariant(
      !NEVER_FORWARD_CROSS_ORIGIN.has(lower),
      `redirect crossOriginHeaders must not include sensitive or internal header '${trimmed}'`,
    );
    seen.add(lower);
  }
  return Object.freeze([...seen]);
}

/**
 * Builds validated, frozen redirect settings.
 *
 * An invalid value is a PROGRAMMER error, the same split 5a's `retrySettings()` applied -- `invariant()`,
 * not a new error leaf. `NonReplayableBodyError` and `SchemeDowngradeError` are the two OPERATIONAL
 * failures a caller can legitimately hit mid-redirect; a bad `maxHops` is neither.
 *
 * `maxHops: 0` needs no special branch here or downstream: `decide()`'s hop-cap gate applies uniformly to
 * every value, and a 0-hop budget simply fails it on the first follow attempt.
 *
 * `Object.freeze` is SHALLOW and does not disarm `Set.prototype.add` at all, so what REDIR-26 actually
 * asks for is the defensive COPY below -- mutating the caller's collection afterwards cannot change
 * policy. The `ReadonlySet` type is what keeps SDK-internal code from writing to it. A "frozen `Set`"
 * would be a promise the runtime cannot keep; do not "fix" this with one.
 *
 * @param overrides - the fields to change; everything else takes the spec default.
 * @returns frozen, validated settings.
 * @throws InvariantViolation for a `maxHops` that is not a non-negative integer, a `locationHeader`
 *   that is blank or carries a byte the header-name grammar forbids, or a `crossOriginHeaders`
 *   entry that is malformed or names a sensitive authentication header or internal marker.
 *
 * @internal
 */
export function redirectSettings(
  overrides?: Partial<RedirectSettings>,
): RedirectSettings {
  const merged = {...DEFAULT_REDIRECT_SETTINGS, ...overrides};
  invariant(
    Number.isInteger(merged.maxHops) && merged.maxHops >= 0,
    `redirect maxHops must be a non-negative integer, got ${String(merged.maxHops)}`,
  );
  // Trimmed and STORED trimmed, then validated as a header name. `HeadersBuilder` trims and validates
  // on the way in, but `Headers.get()` does neither -- it lower-cases the string and looks it up. So an
  // untrimmed or malformed `locationHeader` would not throw anywhere: it would simply never match, and
  // every redirect would come back unfollowed with no error at any layer. Same class of mistake 5a's
  // `attemptHeaderName` check exists for, with a quieter failure mode.
  const locationHeader = merged.locationHeader.trim();
  invariant(
    locationHeader.length > 0 && !hasForbiddenNameByte(locationHeader),
    `redirect locationHeader must be a valid header name, got '${merged.locationHeader}'`,
  );
  const crossOriginHeaders = normalizeCrossOriginHeaders(
    merged.crossOriginHeaders,
  );
  return Object.freeze({
    ...merged,
    locationHeader,
    allowedMethods: new Set(merged.allowedMethods),
    crossOriginHeaders,
  });
}
