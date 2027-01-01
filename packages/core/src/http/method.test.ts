// SPDX-License-Identifier: MIT
// packages/core/src/http/method.test.ts
// Exercises: HTTP-9 (idempotency classification, uppercase wire token)
import {describe, expect, test} from 'bun:test';
import {
  KNOWN_METHODS,
  isKnownMethod,
  isIdempotent,
  isBodyForbidden,
  methodWireToken,
  type Method,
} from './method.js';

describe('isKnownMethod', () => {
  test('accepts every canonical uppercase Method', () => {
    expect(KNOWN_METHODS).toHaveLength(9);
    expect(Object.isFrozen(KNOWN_METHODS)).toBe(true);
    for (const method of KNOWN_METHODS) {
      expect(isKnownMethod(method)).toBe(true);
    }
  });

  test('rejects lower-case, mixed-case, unknown, prototype-named, and non-string values', () => {
    const invalid: readonly unknown[] = [
      'get',
      'post',
      'Get',
      ' GET ',
      'INVALID',
      '',
      'constructor',
      'toString',
      '__proto__',
      123,
      null,
      undefined,
      {},
      [],
      Symbol('GET'),
    ];
    for (const bad of invalid) expect(isKnownMethod(bad)).toBe(false);
  });
});

describe('isIdempotent', () => {
  test('GET, HEAD, OPTIONS, PUT, DELETE are idempotent', () => {
    const idempotent: Method[] = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'];
    for (const method of idempotent) expect(isIdempotent(method)).toBe(true);
  });

  test('POST, PATCH, CONNECT, TRACE are not idempotent', () => {
    const notIdempotent: Method[] = ['POST', 'PATCH', 'CONNECT', 'TRACE'];
    for (const method of notIdempotent)
      expect(isIdempotent(method)).toBe(false);
  });
});

describe('isBodyForbidden', () => {
  test('GET, HEAD, TRACE, CONNECT forbid a body', () => {
    const forbidden: Method[] = ['GET', 'HEAD', 'TRACE', 'CONNECT'];
    for (const method of forbidden) expect(isBodyForbidden(method)).toBe(true);
  });

  test('POST, PUT, DELETE, PATCH, OPTIONS allow a body', () => {
    const allowed: Method[] = ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
    for (const method of allowed) expect(isBodyForbidden(method)).toBe(false);
  });
});

describe('methodWireToken', () => {
  test('equals the uppercase method name for every method', () => {
    for (const method of KNOWN_METHODS)
      expect(methodWireToken(method)).toBe(method.toUpperCase());
  });
});
