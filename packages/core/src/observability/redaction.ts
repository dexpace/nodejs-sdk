// SPDX-License-Identifier: MIT
// packages/core/src/observability/redaction.ts
// Exercises: OBS-11..18
import {invariant} from '../invariant.js';

const DEFAULT_QUERY_ALLOW_LIST = new Set(['api-version']);
const DEFAULT_HEADER_ALLOW_LIST = new Set([
  'content-type',
  'content-length',
  'accept',
  'user-agent',
]);
const MALFORMED_URL_SENTINEL = '[malformed url]';

function redactQueryString(
  search: URLSearchParams,
  allowList: ReadonlySet<string>,
): string {
  const pairs: string[] = [];
  for (const [key, value] of search) {
    const val = allowList.has(key.toLowerCase())
      ? encodeURIComponent(value)
      : '***';
    pairs.push(`${encodeURIComponent(key)}=${val}`);
  }
  return pairs.join('&');
}

function redactFragment(hash: string, allowList: ReadonlySet<string>): string {
  if (hash === '' || hash === '#') return hash;
  const raw = hash.slice(1);
  if (!raw.includes('=')) return hash;
  const tokens = raw.split('&').map(token => {
    const [key, ...rest] = token.split('=');
    if (key === undefined || rest.length === 0) return token;
    return allowList.has(key.toLowerCase()) ? token : `${key}=***`;
  });
  return `#${tokens.join('&')}`;
}

function hasQueryDelimiter(input: URL | string): boolean {
  const raw = typeof input === 'string' ? input : input.href;
  const beforeFragment = raw.split('#')[0] ?? raw;
  return beforeFragment.includes('?');
}

function hasHashDelimiter(input: URL | string): boolean {
  const raw = typeof input === 'string' ? input : input.href;
  return raw.includes('#');
}

const HTTP_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isSchemeContinuation(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b || // +
    code === 0x2d || // -
    code === 0x2e // .
  );
}

function extractLeadingScheme(
  head: string,
): {readonly scheme: string; readonly colonIndex: number} | undefined {
  let i = 0;
  while (i < head.length && head.charCodeAt(i) <= 0x20) i += 1;
  let scheme = '';
  for (; i < head.length; i += 1) {
    const code = head.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code === 0x3a) {
      return scheme.length > 0
        ? {scheme: `${scheme.toLowerCase()}:`, colonIndex: i}
        : undefined;
    }
    const valid =
      scheme.length === 0 ? isAsciiAlpha(code) : isSchemeContinuation(code);
    if (!valid) return undefined;
    scheme += head.charAt(i);
  }
  return undefined;
}

function firstQueryOrFragmentIndex(value: string): number {
  const qIdx = value.indexOf('?');
  const hIdx = value.indexOf('#');
  if (qIdx === -1) return hIdx;
  if (hIdx === -1) return qIdx;
  return Math.min(qIdx, hIdx);
}

function maskUnparseableUserinfo(
  head: string,
  schemeInfo:
    {readonly scheme: string; readonly colonIndex: number} | undefined,
): string {
  const atIdx = head.lastIndexOf('@');
  if (atIdx === -1) return head;
  let prefix = '';
  if (schemeInfo !== undefined) {
    const afterColon = schemeInfo.colonIndex + 1;
    const prefixEnd = head.startsWith('//', afterColon)
      ? afterColon + 2
      : afterColon;
    prefix = head.slice(0, prefixEnd);
  } else if (head.startsWith('//')) {
    prefix = '//';
  }
  return `${prefix}***@${head.slice(atIdx + 1)}`;
}

function isUrlTokenStop(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x60 // `
  );
}

function findSchemeStart(text: string, sepIdx: number): number {
  let start = sepIdx;
  while (start > 0 && isSchemeContinuation(text.charCodeAt(start - 1))) {
    start -= 1;
  }
  if (start === sepIdx || !isAsciiAlpha(text.charCodeAt(start))) {
    return -1;
  }
  return start;
}

/**
 * Redacts sensitive components from a URL according to spec rules (OBS-11..15).
 *
 * Non-`http:`/`https:` schemes (such as `myapp:`, `data:`, `javascript:`, `mailto:`) return ONLY
 * the lowercased scheme (e.g. `myapp:`, `data:`), because opaque bodies and custom-scheme paths can
 * carry OAuth codes, credentials, or PII that query redaction alone does not cover (#191).
 *
 * **The result is a re-rendered URL, not the caller's string with holes in it.** Every input goes
 * through WHATWG `URL`, and the output is assembled from its parsed components, so the normalisations
 * parsing performs come with it: the host is lower-cased, a default port for the scheme
 * (`https://h:443/`) is dropped, a missing path becomes `/`, and percent-encoding is canonicalised.
 * A log line therefore need not match the request line byte for byte. That is inherent to parsing and
 * is left as is deliberately (audit #67 / #80): re-rendering the original authority by hand would mean
 * a second URL renderer in this package, maintained against WHATWG, for no gain in what OBS-11..15
 * actually asks for — that userinfo, non-allow-listed query values and fragment values do not reach a
 * log. Compare identity elsewhere; this is for humans and log pipelines.
 *
 * @param input - the URL or string to redact.
 * @param queryAllowList - set of allowed query parameter names (default: \{api-version\}).
 * @returns the redacted URL string, scheme-only for non-http(s) URLs, or '[malformed url]' if parsing fails.
 *
 * @internal
 */
export function redactUrl(
  input: URL | string,
  queryAllowList: ReadonlySet<string> = DEFAULT_QUERY_ALLOW_LIST,
): string {
  try {
    const url = typeof input === 'string' ? new URL(input) : input;
    if (!HTTP_SCHEMES.has(url.protocol)) {
      return url.protocol;
    }
    const userinfo =
      url.username !== '' || url.password !== '' ? '***:***@' : '';
    const normalizedAllowList =
      queryAllowList === DEFAULT_QUERY_ALLOW_LIST
        ? DEFAULT_QUERY_ALLOW_LIST
        : new Set(Array.from(queryAllowList, k => k.toLowerCase()));
    const query = redactQueryString(url.searchParams, normalizedAllowList);
    let fragment = redactFragment(url.hash, normalizedAllowList);
    // WHATWG URL normalizes empty query '?' and hash '#' to empty strings; preserve original delimiter presence.
    if (fragment === '' && hasHashDelimiter(input)) {
      fragment = '#';
    }
    const separator = query !== '' || hasQueryDelimiter(input) ? '?' : '';
    return `${url.protocol}//${userinfo}${url.host}${url.pathname}${separator}${query}${fragment}`;
  } catch {
    return MALFORMED_URL_SENTINEL;
  }
}

/**
 * Redacts a URL-shaped string that may be an absolute URL, a relative reference, or malformed
 * (used for `Location`/`Content-Location` headers, unfollowed redirect targets, and URL
 * construction errors; OBS-16, #191).
 *
 * Parseable URLs go through {@link redactUrl} (so non-`http:`/`https:` schemes reduce to scheme
 * only). Unparseable or relative values strip everything from the first `?` or `#` onward, return
 * only the scheme for non-`http:`/`https:` leading schemes, mask everything before the last `@`
 * (preserving any leading `http://`, `https://`, or `//` prefix), and append `?***` when a query
 * or fragment was present.
 *
 * @internal
 */
export function redactUrlValue(value: string): string {
  try {
    return redactUrl(new URL(value));
  } catch {
    const cutIdx = firstQueryOrFragmentIndex(value);
    const hasQueryOrFragment = cutIdx !== -1;
    const head = hasQueryOrFragment ? value.slice(0, cutIdx) : value;
    const schemeInfo = extractLeadingScheme(head);
    if (schemeInfo !== undefined && !HTTP_SCHEMES.has(schemeInfo.scheme)) {
      return schemeInfo.scheme;
    }
    const masked = maskUnparseableUserinfo(head, schemeInfo);
    return hasQueryOrFragment ? `${masked}?***` : masked;
  }
}

/**
 * Redacts any `scheme://...` URL tokens embedded inside a free-form message (such as a runtime
 * `TypeError` caught during dispatch) so logging a failure cannot leak URL userinfo, query
 * secrets, or non-HTTP scheme payloads (OBS-11, OBS-12, #191).
 *
 * Uses linear index scanning (no backtracking regexes).
 *
 * @internal
 */
export function redactUrlsInText(text: string): string {
  let searchFrom = 0;
  let sepIdx = text.indexOf('://', searchFrom);
  if (sepIdx === -1) return text;

  let result = '';
  let cursor = 0;
  while (sepIdx !== -1) {
    const start = findSchemeStart(text, sepIdx);
    if (start === -1 || start < cursor) {
      searchFrom = sepIdx + 3;
      sepIdx = text.indexOf('://', searchFrom);
      continue;
    }
    let end = sepIdx + 3;
    while (end < text.length && !isUrlTokenStop(text.charCodeAt(end))) {
      end += 1;
    }
    result += text.slice(cursor, start);
    result += redactUrlValue(text.slice(start, end));
    cursor = end;
    searchFrom = end;
    sepIdx = text.indexOf('://', searchFrom);
  }
  return cursor === 0 ? text : result + text.slice(cursor);
}

/**
 * Policy for handling non-allow-listed headers (OBS-18).
 *
 * @public
 */
export type DroppedHeaderPolicy = 'mark' | 'omit';

const REDACTED_MARKER = 'REDACTED';

/**
 * Redacts a header value based on header name allow-list and policy (OBS-16..18).
 *
 * @param name - the header name.
 * @param value - the header value.
 * @param policy - whether to mark with REDACTED or omit (default: 'mark').
 * @returns the redacted value, or undefined if omitted.
 *
 * @internal
 */
export function redactHeaderValue(
  name: string,
  value: string,
  policy: DroppedHeaderPolicy = 'mark',
): string | undefined {
  invariant(
    typeof name === 'string',
    'redactHeaderValue: name must be a string',
  );
  invariant(
    typeof value === 'string',
    'redactHeaderValue: value must be a string',
  );

  const lowerName = name.toLowerCase();
  if (lowerName === 'location' || lowerName === 'content-location') {
    return redactUrlValue(value);
  }
  if (DEFAULT_HEADER_ALLOW_LIST.has(lowerName)) return value;
  return policy === 'mark' ? REDACTED_MARKER : undefined;
}
