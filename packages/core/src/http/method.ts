// SPDX-License-Identifier: MIT
// packages/core/src/http/method.ts
/**
 * An HTTP request method. Each member's canonical wire token equals its uppercase name (HTTP-9).
 *
 * @public
 */
export type Method =
  | 'GET'
  | 'HEAD'
  | 'POST'
  | 'PUT'
  | 'DELETE'
  | 'CONNECT'
  | 'OPTIONS'
  | 'TRACE'
  | 'PATCH';

const KNOWN_METHOD_MAP: Readonly<Record<Method, true>> = {
  GET: true,
  HEAD: true,
  POST: true,
  PUT: true,
  DELETE: true,
  CONNECT: true,
  OPTIONS: true,
  TRACE: true,
  PATCH: true,
};

/**
 * The canonical uppercase HTTP methods in declaration order (HTTP-9).
 *
 * Derived from a `Record<Method, true>` so adding a variant to {@link Method} without updating
 * this list fails typechecking rather than silently rejecting the new method at runtime.
 */
export const KNOWN_METHODS: readonly Method[] = Object.freeze(
  Object.keys(KNOWN_METHOD_MAP) as Method[],
);

const KNOWN_METHOD_SET: ReadonlySet<string> = new Set(KNOWN_METHODS);

/**
 * Reports whether an arbitrary runtime value is one of the canonical uppercase {@link Method}
 * tokens. Plain JavaScript callers bypass TypeScript's literal union and can pass lower-case
 * methods, unknown tokens, or non-strings; checking membership once here enforces HTTP-7 and
 * HTTP-9 uniformly before a transport ever sees the request.
 *
 * @param value - the caller-supplied value to test.
 * @returns `true` when `value` is a recognized uppercase {@link Method}.
 */
export function isKnownMethod(value: unknown): value is Method {
  return typeof value === 'string' && KNOWN_METHOD_SET.has(value);
}

const IDEMPOTENT_METHODS: ReadonlySet<Method> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'PUT',
  'DELETE',
]);
const BODY_FORBIDDEN_METHODS: ReadonlySet<Method> = new Set([
  'GET',
  'HEAD',
  'TRACE',
  'CONNECT',
]);

/**
 * Reports whether `method` is idempotent — the set `{GET, HEAD, OPTIONS, PUT, DELETE}`.
 *
 * This is the single source both the configurable retry allow-list and the inherent replay-safety
 * gate derive from (HTTP-9); it is deliberately not re-exported from the package barrel.
 *
 * @param method - the method to classify.
 * @returns `true` when the method is idempotent.
 */
export function isIdempotent(method: Method): boolean {
  return IDEMPOTENT_METHODS.has(method);
}

/**
 * Reports whether `method`'s classification forbids a request body — GET, HEAD, TRACE, CONNECT.
 *
 * @param method - the method to classify.
 * @returns `true` when a body must be rejected at construction (HTTP-7).
 */
export function isBodyForbidden(method: Method): boolean {
  return BODY_FORBIDDEN_METHODS.has(method);
}

/**
 * Returns the canonical wire token for `method`, which equals its uppercase name (HTTP-9).
 *
 * @param method - the method to render.
 * @returns the uppercase wire token.
 */
export function methodWireToken(method: Method): string {
  return method;
}
