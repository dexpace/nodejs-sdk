// SPDX-License-Identifier: MIT
// packages/core/src/pagination/origin-guard.ts
import {
  isCrossOrigin,
  originOf,
  type Origin,
} from '../redirect/cross-origin.js';
import {PaginationError} from './errors.js';

/**
 * Formats an RFC 6454 origin tuple for error messages without exposing userinfo, path, or query
 * parameters (XCUT-19).
 */
function formatOrigin(origin: Origin): string {
  const isDefaultPort =
    (origin.scheme === 'http:' && origin.port === 80) ||
    (origin.scheme === 'https:' && origin.port === 443);
  const portSuffix =
    origin.port > 0 && !isDefaultPort ? `:${String(origin.port)}` : '';
  return `${origin.scheme}//${origin.host}${portSuffix}`;
}

/**
 * Throws {@link PaginationError} when `target` differs from `initialOrigin` in scheme,
 * case-insensitive host, or effective port.
 *
 * Deliberately narrows `PAGE-19` ("absolute targets used as-is") to uphold `AUTH-29`: each page is
 * dispatched as a fresh request, so following a cross-origin next link would send the initial
 * origin's credentials (pipeline auth or caller-set headers) to a foreign host. Recorded in
 * `docs/deviations.md` under "Deviations recorded outside a phase".
 *
 * @internal
 */
export function assertSameOrigin(initialOrigin: Origin, target: URL): void {
  if (isCrossOrigin(initialOrigin, target)) {
    throw new PaginationError(
      `refusing to follow cross-origin pagination target from ${formatOrigin(initialOrigin)} to ${formatOrigin(originOf(target))}`,
    );
  }
}

/**
 * Resolves a fetcher `nextLink` against `baseUrl` and verifies it shares `initialOrigin`. Fails
 * closed with {@link PaginationError} when the link cannot be parsed to verify its origin.
 *
 * @internal
 */
export function assertSameOriginLink(
  initialOrigin: Origin,
  link: string,
  baseUrl: URL,
): void {
  let resolved: URL;
  try {
    resolved = new URL(link, baseUrl);
  } catch (cause: unknown) {
    throw new PaginationError(
      'refusing to follow unparseable pagination nextLink; cannot verify origin',
      {cause},
    );
  }
  assertSameOrigin(initialOrigin, resolved);
}
