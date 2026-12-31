// SPDX-License-Identifier: MIT
// packages/transport-shared/src/response-body-stream.test.ts
// Exercises: SERDE-12, TRANSPORT-20, TRANSPORT-25 (shared mid-body read error mapping and
// demand-driven ReadableStream wrapping used by both shipped transports).
import {describe, expect, test} from 'bun:test';
import {
  CancellationError,
  isIoError,
  TransportFailureError,
} from '@dexpace/core';
import {
  toBodyReadFailure,
  wrapResponseBodyStream,
} from './response-body-stream.js';

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('expected promise to reject');
}

describe('toBodyReadFailure', () => {
  test('wraps Node fetch TypeError("terminated") with cause message and preserves cause', () => {
    const inner = new Error('other side closed');
    const outer = new TypeError('terminated', {cause: inner});
    const mapped = toBodyReadFailure(outer);
    expect(mapped).toBeInstanceOf(TransportFailureError);
    expect(isIoError(mapped)).toBe(true);
    expect(mapped.message).toBe('terminated: other side closed');
    expect(mapped.cause).toBe(outer);
  });

  test('wraps an Error without a cause using its own message', () => {
    const native = new Error('other side closed');
    const mapped = toBodyReadFailure(native);
    expect(mapped).toBeInstanceOf(TransportFailureError);
    expect(mapped.message).toBe('other side closed');
    expect(mapped.cause).toBe(native);
  });

  test('avoids duplicating cause message when already included, and handles empty messages', () => {
    const dup = new Error('terminated: other side closed', {
      cause: new Error('other side closed'),
    });
    expect(toBodyReadFailure(dup).message).toBe(
      'terminated: other side closed',
    );

    const emptyOuter = new Error('', {cause: new Error('inner detail')});
    expect(toBodyReadFailure(emptyOuter).message).toBe('inner detail');

    const emptyBoth = new Error('');
    expect(toBodyReadFailure(emptyBoth, 'fallback').message).toBe('fallback');
  });

  test('wraps non-Error rejections with the fallback message and cause preserved', () => {
    const mapped = toBodyReadFailure('socket gone', 'body read failed');
    expect(mapped).toBeInstanceOf(TransportFailureError);
    expect(mapped.message).toBe('body read failed');
    expect(mapped.cause).toBe('socket gone');
  });

  test('returns an existing DexpaceError unchanged without double-wrapping', () => {
    const existing = new TransportFailureError('already mapped');
    expect(toBodyReadFailure(existing)).toBe(existing);
    const cancelled = new CancellationError('cancelled');
    expect(toBodyReadFailure(cancelled)).toBe(cancelled);
  });
});

describe('wrapResponseBodyStream reads', () => {
  test('streams chunks lazily and unlocks source on clean EOF', async () => {
    let pulls = 0;
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          const next = chunks.shift();
          if (next === undefined) controller.close();
          else controller.enqueue(next);
        },
      },
      {highWaterMark: 0},
    );

    const wrapped = wrapResponseBodyStream(source);
    // Demand-driven: wrapping does not pull or lock the underlying stream ahead of a read.
    expect(pulls).toBe(0);
    expect(source.locked).toBe(false);

    const reader = wrapped.getReader();
    const collected: number[] = [];
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      collected.push(...value);
    }
    reader.releaseLock();

    expect(collected).toEqual([1, 2, 3]);
    expect(source.locked).toBe(false);
  });

  test('maps a mid-stream native failure to TransportFailureError and unlocks source', async () => {
    const native = new TypeError('terminated', {
      cause: new Error('other side closed'),
    });
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new Uint8Array([9]));
            return;
          }
          controller.error(native);
        },
      },
      {highWaterMark: 0},
    );

    const wrapped = wrapResponseBodyStream(source);
    const reader = wrapped.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect([...(first.value ?? [])]).toEqual([9]);

    const error = await rejection(reader.read());
    reader.releaseLock();

    expect(error).toBeInstanceOf(TransportFailureError);
    expect(isIoError(error)).toBe(true);
    expect((error as TransportFailureError).cause).toBe(native);
    expect(source.locked).toBe(false);
  });
});

describe('wrapResponseBodyStream error passthrough and cancellation', () => {
  test('preserves an already-mapped DexpaceError without double-wrapping', async () => {
    const existing = new TransportFailureError('already typed');
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(existing);
      },
    });
    const wrapped = wrapResponseBodyStream(source);
    const reader = wrapped.getReader();
    const error = await rejection(reader.read());
    reader.releaseLock();
    expect(error).toBe(existing);
  });

  test('cancelling an unread stream cancels source directly without pulling', async () => {
    let pulls = 0;
    let cancelReason: unknown;
    const source = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulls += 1;
        },
        cancel(reason) {
          cancelReason = reason;
        },
      },
      {highWaterMark: 0},
    );

    const wrapped = wrapResponseBodyStream(source);
    await wrapped.cancel('not needed');
    expect(pulls).toBe(0);
    expect(cancelReason).toBe('not needed');
  });

  test('cancelling while a pull is pending cancels the active reader cleanly', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>(
      {
        pull() {
          return new Promise<void>(() => undefined);
        },
        cancel() {
          cancelled = true;
        },
      },
      {highWaterMark: 0},
    );

    const wrapped = wrapResponseBodyStream(source);
    const reader = wrapped.getReader();
    const pendingRead = reader.read();
    await reader.cancel('stop');
    reader.releaseLock();
    const readResult = await pendingRead;
    expect(readResult.done).toBe(true);
    expect(cancelled).toBe(true);
    expect(source.locked).toBe(false);
  });
});

describe('wrapResponseBodyStream cancel failure handling', () => {
  test('cancelling an unread stream that already errored resolves cleanly without repeating stored error', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('peer reset before read'));
      },
    });
    const wrapped = wrapResponseBodyStream(source);
    await wrapped.cancel();
  });

  test('maps a genuine cancel failure on a live stream to TransportFailureError', async () => {
    const cancelFailure = new Error('cancel exploded');
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        throw cancelFailure;
      },
    });
    const wrapped = wrapResponseBodyStream(source);
    const error = await rejection(wrapped.cancel());
    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).cause).toBe(cancelFailure);
  });

  test('maps a genuine cancel failure on an active reader to TransportFailureError', async () => {
    const cancelFailure = new Error('active cancel exploded');
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new Uint8Array([1]));
          }
        },
        cancel() {
          throw cancelFailure;
        },
      },
      {highWaterMark: 0},
    );
    const wrapped = wrapResponseBodyStream(source);
    const reader = wrapped.getReader();
    await reader.read();
    const error = await rejection(reader.cancel());
    reader.releaseLock();
    expect(error).toBeInstanceOf(TransportFailureError);
    expect((error as TransportFailureError).cause).toBe(cancelFailure);
    expect(source.locked).toBe(false);
  });
});
