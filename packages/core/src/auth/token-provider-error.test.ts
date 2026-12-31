// SPDX-License-Identifier: MIT
// packages/core/src/auth/token-provider-error.test.ts
// Exercises: AUTH-11 (marking a TokenProvider throwable never wraps or mutates it, preserving
// original identity and properties even on frozen objects), issue #184 (WeakSet marker for
// distinguishing token-provider failures from API exchange failures in retry classification).
import {describe, expect, test} from 'bun:test';
import {HttpStatusError} from '../body/http-status-error.js';
import {TransportFailureError} from '../io/errors.js';
import {
  isTokenProviderFailure,
  markTokenProviderFailure,
} from './token-provider-error.js';

describe('token-provider-error marker (issue #184, AUTH-11)', () => {
  test('marks object errors without mutating own properties and leaves unmarked peers false', () => {
    const marked = new HttpStatusError(503, undefined, undefined);
    const unmarked = new HttpStatusError(503, undefined, undefined);
    const ownKeysBefore = Object.getOwnPropertyNames(marked).sort();

    expect(isTokenProviderFailure(marked)).toBe(false);
    markTokenProviderFailure(marked);

    expect(isTokenProviderFailure(marked)).toBe(true);
    // Reading does not consume the mark (required for coalesced callers and nested retries).
    expect(isTokenProviderFailure(marked)).toBe(true);
    expect(isTokenProviderFailure(unmarked)).toBe(false);
    expect(Object.getOwnPropertyNames(marked).sort()).toEqual(ownKeysBefore);
  });

  test('marks frozen and non-extensible errors without throwing', () => {
    const frozen = Object.freeze(new TransportFailureError('frozen failure'));

    expect(() => {
      markTokenProviderFailure(frozen);
    }).not.toThrow();
    expect(isTokenProviderFailure(frozen)).toBe(true);
  });

  test('marks thrown functions (which are valid WeakSet keys)', () => {
    const fn = (): void => undefined;

    expect(isTokenProviderFailure(fn)).toBe(false);
    markTokenProviderFailure(fn);
    expect(isTokenProviderFailure(fn)).toBe(true);
  });

  test('ignores primitives and registered symbols without throwing', () => {
    const primitives: readonly unknown[] = [
      'string error',
      503,
      true,
      null,
      undefined,
      Symbol('local'),
      Symbol.for('dexpace.test.registered'),
    ];

    for (const value of primitives) {
      expect(() => {
        markTokenProviderFailure(value);
      }).not.toThrow();
      expect(isTokenProviderFailure(value)).toBe(false);
    }
  });
});
