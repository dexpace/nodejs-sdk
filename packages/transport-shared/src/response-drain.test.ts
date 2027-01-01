// SPDX-License-Identifier: MIT
// packages/transport-shared/src/response-drain.test.ts
// Exercises: TRANSPORT-25 (bounded drain on close preserves keep-alive without hanging),
// BODY-15 / HTTP-43 (idempotent, non-throwing teardown on close)
import {describe, expect, test} from 'bun:test';
import {Headers} from '@dexpace/core';
import {
  DEFAULT_DRAIN_MAX_BYTES,
  DEFAULT_DRAIN_MAX_MS,
  drainBounded,
  fromReadableStream,
  parseKnownContentLength,
  toDrainableStream,
  type ChunkReadResult,
  type DrainableChunkSource,
} from './response-drain.js';

function delayedChunk(
  bytes: Uint8Array,
  delayMs: number,
): Promise<ChunkReadResult> {
  return new Promise(resolve => {
    setTimeout(() => {
      resolve({done: false, value: bytes});
    }, delayMs);
  });
}

describe('parseKnownContentLength', () => {
  test('parses a valid non-negative decimal integer', () => {
    const zero = Headers.newBuilder().set('Content-Length', '0').build();
    const small = Headers.newBuilder().set('Content-Length', '28').build();
    const large = Headers.newBuilder().set('Content-Length', '524288').build();
    expect(parseKnownContentLength(zero)).toBe(0);
    expect(parseKnownContentLength(small)).toBe(28);
    expect(parseKnownContentLength(large)).toBe(524288);
  });

  test('returns undefined when absent or accompanied by Transfer-Encoding', () => {
    const empty = Headers.newBuilder().build();
    const chunked = Headers.newBuilder()
      .set('Content-Length', '524288')
      .set('Transfer-Encoding', 'chunked')
      .build();
    expect(parseKnownContentLength(empty)).toBeUndefined();
    expect(parseKnownContentLength(chunked)).toBeUndefined();
  });

  test('accepts matching repeated values and rejects conflicting or malformed values', () => {
    const repeatedMatch = Headers.newBuilder()
      .add('Content-Length', '128')
      .add('Content-Length', '128')
      .build();
    const commaMatch = Headers.newBuilder()
      .set('Content-Length', '128, 128')
      .build();
    const mismatch = Headers.newBuilder()
      .set('Content-Length', '100, 200')
      .build();
    expect(parseKnownContentLength(repeatedMatch)).toBe(128);
    expect(parseKnownContentLength(commaMatch)).toBe(128);
    expect(parseKnownContentLength(mismatch)).toBeUndefined();

    for (const bad of ['', 'abc', '-1', '10.5', '9007199254740993']) {
      const headers = Headers.newBuilder().set('Content-Length', bad).build();
      expect(parseKnownContentLength(headers)).toBeUndefined();
    }
  });
});

describe('drainBounded defaults and timer cleanup', () => {
  test('exports the expected default bounds (128 KiB and 100 ms)', () => {
    expect(DEFAULT_DRAIN_MAX_BYTES).toBe(128 * 1024);
    expect(DEFAULT_DRAIN_MAX_MS).toBe(100);
  });

  test('drains a short delayed body to EOF without aborting and clears its timer', async () => {
    let index = 0;
    let aborted = false;
    let released = false;
    const chunks = [new Uint8Array(14), new Uint8Array(14)];
    const source: DrainableChunkSource = {
      next: () => {
        const chunk = chunks[index];
        index += 1;
        if (chunk === undefined) {
          return Promise.resolve({done: true, value: undefined});
        }
        return delayedChunk(chunk, 3);
      },
      abort: () => {
        aborted = true;
      },
      release: () => {
        released = true;
      },
    };

    const originalClearTimeout = globalThis.clearTimeout;
    let cleared = 0;
    globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
      cleared += 1;
      originalClearTimeout(...args);
    }) as typeof clearTimeout;

    try {
      const started = performance.now();
      const outcome = await drainBounded(source, 'close', {
        maxBytes: 128 * 1024,
        maxMs: 10_000,
      });
      expect(outcome).toBe('eof');
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(aborted).toBe(false);
      expect(released).toBe(true);
      expect(cleared).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});

describe('drainBounded exact and exceeded byte bounds', () => {
  test('allows an exact maxBytes body to reach EOF without aborting', async () => {
    let pulls = 0;
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () => {
        pulls += 1;
        if (pulls <= 2) {
          return Promise.resolve({
            done: false,
            value: new Uint8Array(64 * 1024),
          });
        }
        return Promise.resolve({done: true, value: undefined});
      },
      abort: () => {
        aborted = true;
      },
    };
    const outcome = await drainBounded(source, undefined, {
      maxBytes: 128 * 1024,
      maxMs: 100,
    });
    expect(outcome).toBe('eof');
    expect(aborted).toBe(false);
  });

  test('stops and aborts immediately when drained bytes exceed maxBytes', async () => {
    let pulls = 0;
    let abortReason: unknown;
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () => {
        pulls += 1;
        return Promise.resolve({done: false, value: new Uint8Array(64 * 1024)});
      },
      abort: reason => {
        aborted = true;
        abortReason = reason;
      },
    };
    const outcome = await drainBounded(source, 'too-big', {
      maxBytes: 128 * 1024,
      maxMs: 5_000,
    });
    expect(outcome).toBe('limit');
    // Two 64 KiB chunks hit 128 KiB (still allowed to check EOF); the third pushes to 192 KiB > 128 KiB.
    expect(pulls).toBe(3);
    expect(aborted).toBe(true);
    expect(abortReason).toBe('too-big');
  });
});

describe('drainBounded content-length skip and time bounds', () => {
  test('skips draining when declared contentLength exceeds maxBytes', async () => {
    let pulls = 0;
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () => {
        pulls += 1;
        return new Promise(() => undefined);
      },
      abort: () => {
        aborted = true;
      },
    };
    const started = performance.now();
    const outcome = await drainBounded(source, 'large', {
      maxBytes: 128 * 1024,
      maxMs: 5_000,
      contentLength: 128 * 1024 + 1,
    });
    expect(outcome).toBe('limit');
    expect(pulls).toBe(0);
    expect(aborted).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
  });

  test('stops and aborts promptly when a stalled stream hits maxMs without unhandled rejections', async () => {
    let rejectPending!: (error: Error) => void;
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () =>
        new Promise((_resolve, reject) => {
          rejectPending = reject;
        }),
      abort: () => {
        aborted = true;
        // Mirrors Node Readable[Symbol.asyncIterator](), whose pending next() rejects when destroyed.
        rejectPending(new Error('stream aborted'));
      },
    };
    const started = performance.now();
    const outcome = await drainBounded(source, undefined, {
      maxBytes: 128 * 1024,
      maxMs: 40,
    });
    const elapsed = performance.now() - started;
    expect(outcome).toBe('timeout');
    expect(aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(30);
    expect(elapsed).toBeLessThan(500);
    // Let a timer turn pass so any unhandled rejection would surface inside this test.
    await new Promise(resolve => setTimeout(resolve, 10));
  });
});

describe('drainBounded zero-byte flood and non-positive maxMs', () => {
  test('breaks out of a microtask flood of zero-byte chunks at maxMs', async () => {
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () => Promise.resolve({done: false, value: new Uint8Array(0)}),
      abort: () => {
        aborted = true;
      },
    };
    const started = performance.now();
    const outcome = await drainBounded(source, undefined, {
      maxBytes: 128 * 1024,
      maxMs: 25,
    });
    expect(outcome).toBe('timeout');
    expect(aborted).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('aborts immediately when maxMs is zero or negative', async () => {
    let pulls = 0;
    let aborted = false;
    const source: DrainableChunkSource = {
      next: () => {
        pulls += 1;
        return new Promise(() => undefined);
      },
      abort: () => {
        aborted = true;
      },
    };
    const outcome = await drainBounded(source, undefined, {maxMs: 0});
    expect(outcome).toBe('timeout');
    expect(pulls).toBe(0);
    expect(aborted).toBe(true);
  });
});

describe('drainBounded error swallowing and pendingRead reuse', () => {
  test('swallows async read errors, sync throws, and abort errors so close stays non-throwing', async () => {
    let asyncAborted = false;
    const asyncFailing: DrainableChunkSource = {
      next: () => Promise.reject(new Error('peer reset')),
      abort: () => {
        asyncAborted = true;
        return Promise.reject(new Error('already destroyed'));
      },
    };
    expect(
      await drainBounded(asyncFailing, undefined, {
        maxBytes: 128 * 1024,
        maxMs: 100,
      }),
    ).toBe('error');
    expect(asyncAborted).toBe(true);

    let syncAborted = false;
    const syncFailing: DrainableChunkSource = {
      next: () => {
        throw new Error('sync next throw');
      },
      abort: () => {
        syncAborted = true;
      },
    };
    expect(
      await drainBounded(syncFailing, undefined, {
        maxBytes: 128 * 1024,
        maxMs: 100,
      }),
    ).toBe('error');
    expect(syncAborted).toBe(true);
  });

  test('reuses an already in-flight pendingRead instead of issuing a second concurrent read', async () => {
    let pulls = 0;
    let aborted = false;
    let resolveFirst!: (value: ChunkReadResult) => void;
    const pendingRead = new Promise<ChunkReadResult>(resolve => {
      resolveFirst = resolve;
    });
    const source: DrainableChunkSource = {
      next: () => {
        pulls += 1;
        return Promise.resolve({done: true, value: undefined});
      },
      abort: () => {
        aborted = true;
      },
    };
    setTimeout(() => {
      resolveFirst({done: false, value: new Uint8Array([1, 2, 3])});
    }, 5);
    const outcome = await drainBounded(source, undefined, {
      maxBytes: 1024,
      maxMs: 100,
      pendingRead,
    });
    expect(outcome).toBe('eof');
    expect(pulls).toBe(1);
    expect(aborted).toBe(false);
  });
});

describe('toDrainableStream lazy pull and EOF lifecycle', () => {
  test('is demand-driven and never pulls before a consumer reads', async () => {
    let pulls = 0;
    const stream = toDrainableStream({
      next: () => {
        pulls += 1;
        return Promise.resolve({done: true, value: undefined});
      },
      abort: () => undefined,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(pulls).toBe(0);
    await stream.cancel();
  });

  test('reads every chunk to EOF and makes a subsequent cancel a no-op', async () => {
    let aborted = false;
    let released = false;
    const payloads = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
    let index = 0;
    const stream = toDrainableStream({
      next: () => {
        const chunk = payloads[index];
        index += 1;
        return Promise.resolve(
          chunk === undefined
            ? {done: true, value: undefined}
            : {done: false, value: chunk},
        );
      },
      abort: () => {
        aborted = true;
      },
      release: () => {
        released = true;
      },
    });
    const reader = stream.getReader();
    const collected: number[] = [];
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      collected.push(...value);
    }
    reader.releaseLock();
    await stream.cancel();
    expect(collected).toEqual([1, 2, 3, 4]);
    expect(released).toBe(true);
    expect(aborted).toBe(false);
  });
});

describe('toDrainableStream partial-read cancel', () => {
  test('drains the unread tail after a partial read even when original contentLength exceeded maxBytes', async () => {
    let aborted = false;
    let released = false;
    let index = 0;
    const payloads = [new Uint8Array(100), new Uint8Array(10)];
    const stream = toDrainableStream(
      {
        next: () => {
          const chunk = payloads[index];
          index += 1;
          if (chunk === undefined) {
            return Promise.resolve({done: true, value: undefined});
          }
          return index === 2
            ? delayedChunk(chunk, 5)
            : Promise.resolve({done: false, value: chunk});
        },
        abort: () => {
          aborted = true;
        },
        release: () => {
          released = true;
        },
      },
      {maxBytes: 50, maxMs: 100, contentLength: 110},
    );
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBe(100);
    reader.releaseLock();
    // Only 10 bytes remain, well inside maxBytes=50, so cancel() drains to EOF without aborting.
    await stream.cancel();
    expect(aborted).toBe(false);
    expect(released).toBe(true);
  });
});

describe('toDrainableStream concurrent cancel', () => {
  test('coordinates cancel() arriving while a pull() is already in flight', async () => {
    let pulls = 0;
    let aborted = false;
    let released = false;
    let resolvePending!: (value: ChunkReadResult) => void;
    const stream = toDrainableStream(
      {
        next: () => {
          pulls += 1;
          if (pulls === 1) {
            return new Promise(resolve => {
              resolvePending = resolve;
            });
          }
          return Promise.resolve({done: true, value: undefined});
        },
        abort: () => {
          aborted = true;
        },
        release: () => {
          released = true;
        },
      },
      {maxBytes: 1024, maxMs: 100},
    );
    const reader = stream.getReader();
    const pendingRead = reader.read();
    const cancelling = reader.cancel('done');
    setTimeout(() => {
      resolvePending({done: false, value: new Uint8Array([9, 8, 7])});
    }, 5);
    expect((await pendingRead).done).toBe(true);
    await cancelling;
    expect(pulls).toBe(2);
    expect(aborted).toBe(false);
    expect(released).toBe(true);
  });
});

describe('toDrainableStream error propagation', () => {
  test('propagates read errors to the consumer and releases the source', async () => {
    let released = false;
    const stream = toDrainableStream({
      next: () => Promise.reject(new Error('wire broke')),
      abort: () => undefined,
      release: () => {
        released = true;
      },
    });
    const reader = stream.getReader();
    let caught: unknown;
    try {
      await reader.read();
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('wire broke');
    expect(released).toBe(true);
  });
});

describe('fromReadableStream', () => {
  test('drains a short stream, cancels an active stalled reader, and fast-skips oversized', async () => {
    let shortCancelled = false;
    const shortNative = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          controller.close();
        }, 5);
      },
      cancel() {
        shortCancelled = true;
      },
    });
    await toDrainableStream(fromReadableStream(shortNative)).cancel();
    expect(shortCancelled).toBe(false);

    let stalledCancelled = false;
    const stalledNative = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        stalledCancelled = true;
      },
    });
    await toDrainableStream(fromReadableStream(stalledNative), {
      maxBytes: 128 * 1024,
      maxMs: 25,
    }).cancel();
    expect(stalledCancelled).toBe(true);

    let bigCancelled = false;
    const bigNative = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        bigCancelled = true;
      },
    });
    await toDrainableStream(fromReadableStream(bigNative), {
      maxBytes: 128 * 1024,
      maxMs: 5_000,
      contentLength: 512 * 1024,
    }).cancel();
    expect(bigCancelled).toBe(true);
  });
});
