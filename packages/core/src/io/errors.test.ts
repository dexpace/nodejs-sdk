// SPDX-License-Identifier: MIT
// packages/core/src/io/errors.test.ts
// Exercises: IO-4/IO-11/IO-12/IO-15 (EndOfStreamError), IO-17 (SourceContractViolationError),
// IO-24/IO-42 (ClosedResourceError), IO-9 (AllocationLimitError)
import {describe, expect, test} from 'bun:test';
import {DexpaceError} from '../http/errors.js';
import {
  AllocationLimitError,
  ClosedResourceError,
  EndOfStreamError,
  IoError,
  isIoError,
  SourceContractViolationError,
  TransportFailureError,
} from './errors.js';

describe('IoError tree', () => {
  test('IoError descends from DexpaceError', () => {
    expect(new IoError('boom')).toBeInstanceOf(DexpaceError);
  });

  test('every leaf descends from DexpaceError directly, not through IoError (Phase 3b retrofit)', () => {
    expect(new EndOfStreamError(3, 8)).toBeInstanceOf(DexpaceError);
    expect(new EndOfStreamError(3, 8)).not.toBeInstanceOf(IoError);
    expect(new SourceContractViolationError('zero read')).toBeInstanceOf(
      DexpaceError,
    );
    expect(new ClosedResourceError('BufferedSource')).toBeInstanceOf(
      DexpaceError,
    );
    expect(new AllocationLimitError(9, 8)).toBeInstanceOf(DexpaceError);
  });

  test('each error sets name from its own constructor', () => {
    expect(new EndOfStreamError(3, 8).name).toBe('EndOfStreamError');
    expect(new ClosedResourceError('ByteQueue').name).toBe(
      'ClosedResourceError',
    );
  });

  test('EndOfStreamError names delivered-of-requested as typed fields and in the message', () => {
    const error = new EndOfStreamError(3, 8);
    expect(error.delivered).toBe(3);
    expect(error.requested).toBe(8);
    expect(error.message).toBe('end of stream: delivered 3 of 8 bytes');
  });

  test('ClosedResourceError names the resource and is distinct from end-of-stream', () => {
    const error = new ClosedResourceError('BufferedSource');
    expect(error.message).toBe('BufferedSource is closed');
    expect(error).not.toBeInstanceOf(EndOfStreamError);
  });

  test('AllocationLimitError points at streaming alternatives', () => {
    const error = new AllocationLimitError(5_000, 4_000);
    expect(error.requested).toBe(5_000);
    expect(error.limit).toBe(4_000);
    expect(error.message).toBe(
      'cannot materialize 5000 bytes as one array (limit 4000); stream the body instead',
    );
  });

  test('cause chains through', () => {
    const cause = new RangeError('array too large');
    expect(new AllocationLimitError(5, 4, {cause}).cause).toBe(cause);
  });

  test('isIoError groups every leaf, including bare IoError, without a class tier', () => {
    expect(isIoError(new IoError('x'))).toBe(true);
    expect(isIoError(new EndOfStreamError(1, 2))).toBe(true);
    expect(isIoError(new SourceContractViolationError('x'))).toBe(true);
    expect(isIoError(new ClosedResourceError('x'))).toBe(true);
    expect(isIoError(new AllocationLimitError(1, 2))).toBe(true);
    expect(isIoError(new DexpaceError('other'))).toBe(false);
    expect(isIoError(new Error('plain'))).toBe(false);
  });
});

describe('TransportFailureError (TRANSPORT-20)', () => {
  test('is an IoError subtype', () => {
    const error = new TransportFailureError('connect ECONNREFUSED');
    expect(error).toBeInstanceOf(IoError);
    expect(error.name).toBe('TransportFailureError');
  });

  test('carries an optional cause', () => {
    const cause = new Error('ECONNREFUSED');
    const error = new TransportFailureError('connect failed', {cause});
    expect(error.cause).toBe(cause);
  });
});

function defineBrands(
  ctor: {prototype: object},
  keys: readonly string[],
): void {
  for (const key of keys) {
    Object.defineProperty(ctor.prototype, Symbol.for(key), {value: true});
  }
}

describe('IoError cross-copy branding', () => {
  test('matches cross-copy prototype brands while keeping superclass and 2-level boundaries exact', () => {
    class ForeignTransportFailure extends Error {}
    defineBrands(ForeignTransportFailure, [
      'dexpace.error.DexpaceError',
      'dexpace.error.IoError',
      'dexpace.error.TransportFailureError',
    ]);
    const foreignTfe = new ForeignTransportFailure('reset');
    expect(foreignTfe instanceof TransportFailureError).toBe(true);
    expect(foreignTfe instanceof IoError).toBe(true);
    expect(foreignTfe instanceof DexpaceError).toBe(true);
    expect(isIoError(foreignTfe)).toBe(true);

    class ForeignIoError extends Error {}
    defineBrands(ForeignIoError, [
      'dexpace.error.DexpaceError',
      'dexpace.error.IoError',
    ]);
    const foreignIo = new ForeignIoError('io');
    expect(foreignIo instanceof IoError).toBe(true);
    expect(foreignIo instanceof TransportFailureError).toBe(false);
    expect(isIoError(foreignIo)).toBe(true);

    class ForeignEndOfStream extends Error {}
    defineBrands(ForeignEndOfStream, [
      'dexpace.error.DexpaceError',
      'dexpace.error.EndOfStreamError',
    ]);
    const foreignEos = new ForeignEndOfStream('eof');
    expect(foreignEos instanceof EndOfStreamError).toBe(true);
    expect(foreignEos instanceof IoError).toBe(false);
    expect(isIoError(foreignEos)).toBe(true);
  });

  test('preserves instanceof for user subclasses of IoError without false positives', () => {
    class UserIoSubclass extends IoError {}
    const userErr = new UserIoSubclass('custom');
    expect(userErr instanceof UserIoSubclass).toBe(true);
    expect(userErr instanceof IoError).toBe(true);
    expect(userErr instanceof TransportFailureError).toBe(false);
    expect(new IoError('plain') instanceof UserIoSubclass).toBe(false);
    expect(new TransportFailureError('tfe') instanceof UserIoSubclass).toBe(
      false,
    );
  });
});
