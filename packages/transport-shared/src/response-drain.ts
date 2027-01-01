// SPDX-License-Identifier: MIT
// packages/transport-shared/src/response-drain.ts
import type {Headers} from '@dexpace/core';

/**
 * Default maximum number of unread response bytes discarded on `close()` in order to return an
 * HTTP/1.1 keep-alive connection to its pool (128 KiB, matching undici's `BodyReadable.dump()`).
 *
 * @internal
 */
export const DEFAULT_DRAIN_MAX_BYTES = 128 * 1024;

/**
 * Default maximum wall-clock duration spent discarding unread response bytes on `close()` before
 * cancelling the underlying stream (100 ms, matching the Java reference transport so a stalled or
 * endless body cannot hang `close()`).
 *
 * @internal
 */
export const DEFAULT_DRAIN_MAX_MS = 100;

/**
 * One step returned by {@link DrainableChunkSource.next}; compatible with both
 * `ReadableStreamDefaultReader.read()` (whose done result omits `value`) and `AsyncIterator.next()`.
 *
 * @internal
 */
export type ChunkReadResult =
  | {readonly done?: false | undefined; readonly value: Uint8Array}
  | {readonly done: true; readonly value?: unknown};

/**
 * A pull-based chunk source backed by a transport's native response body.
 *
 * @internal
 */
export interface DrainableChunkSource {
  /** Pulls the next byte chunk, resolving `{done: true}` once the body reaches EOF. */
  next(): Promise<ChunkReadResult>;
  /**
   * Cancels or destroys the underlying native body when draining cannot finish within its bounds or
   * fails. Any thrown or rejected error is swallowed so `close()` stays idempotent.
   */
  abort(reason: unknown): Promise<void> | void;
  /**
   * Optional cleanup invoked after the source reaches EOF naturally (for example, releasing a Web
   * Streams reader lock). Never tears down the underlying connection.
   */
  release?(): void;
}

/**
 * Bounds and hints for {@link drainBounded} and {@link toDrainableStream}.
 *
 * @internal
 */
export interface BoundedDrainOptions {
  /** Inclusive byte limit for speculative draining; defaults to {@link DEFAULT_DRAIN_MAX_BYTES}. */
  readonly maxBytes?: number | undefined;
  /** Maximum milliseconds to spend draining before cancelling; defaults to {@link DEFAULT_DRAIN_MAX_MS}. */
  readonly maxMs?: number | undefined;
  /**
   * Known declared `Content-Length` of the response body, if unambiguous and valid. When strictly
   * greater than `maxBytes` and no bytes have been consumed yet, draining is skipped and the
   * underlying stream is cancelled immediately.
   */
  readonly contentLength?: number | undefined;
  /**
   * An already in-flight `next()` promise (for example, from an active `pull()` interrupted by
   * `cancel()`), reused as the first drain read rather than issuing a duplicate concurrent pull.
   */
  readonly pendingRead?: Promise<ChunkReadResult> | undefined;
}

/**
 * Why {@link drainBounded} stopped: reached EOF cleanly, hit the byte bound, hit the time bound, or
 * hit a read error.
 *
 * @internal
 */
export type DrainOutcome = 'eof' | 'limit' | 'timeout' | 'error';

type ReadStep =
  | {readonly kind: 'chunk'; readonly result: ChunkReadResult}
  | {readonly kind: 'error'}
  | {readonly kind: 'timeout'};

const TIMEOUT_STEP: ReadStep = {kind: 'timeout'};

/**
 * Extracts an unambiguous, non-negative integer `Content-Length` from response headers when no
 * `Transfer-Encoding` overrides it (RFC 9112 §6.3). Returns `undefined` when absent, malformed, or
 * conflicting so callers never skip draining based on an uncertain header.
 *
 * @param headers - the adapted inbound response headers.
 * @returns the declared byte length, or `undefined` when unknown or overridden.
 *
 * @internal
 */
export function parseKnownContentLength(headers: Headers): number | undefined {
  if (headers.has('transfer-encoding')) return undefined;
  const raw = headers.getAll('content-length');
  if (raw.length === 0) return undefined;
  const tokens = raw.flatMap(entry => entry.split(','));
  let known: number | undefined;
  for (const token of tokens) {
    const trimmed = token.trim();
    if (!/^\d+$/u.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) return undefined;
    if (known !== undefined && known !== parsed) return undefined;
    known = parsed;
  }
  return known;
}

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    (timer as {unref(): void}).unref();
  }
}

async function safeAbort(
  source: DrainableChunkSource,
  reason: unknown,
): Promise<void> {
  try {
    await source.abort(reason);
  } catch {
    // Teardown on close() is best-effort and must stay idempotent even when the underlying socket
    // or stream has already errored or been destroyed (TRANSPORT-25).
  }
}

function safeRelease(source: DrainableChunkSource): void {
  try {
    source.release?.();
  } catch {
    // Releasing a reader lock after EOF is best-effort cleanup.
  }
}

function invokeNext(source: DrainableChunkSource): Promise<ChunkReadResult> {
  try {
    return source.next();
  } catch {
    return Promise.reject(new Error('response body read failed'));
  }
}

/**
 * Attaches both fulfillment and rejection handlers to `read` so a read that rejects after the
 * deadline wins `Promise.race` is always observed and never leaks an unhandled rejection.
 */
function observeRead(read: Promise<ChunkReadResult>): Promise<ReadStep> {
  return read.then(
    result => ({kind: 'chunk', result}),
    () => ({kind: 'error'}),
  );
}

interface DrainBudget {
  readonly maxBytes: number;
  readonly maxMs: number;
  readonly pendingRead: Promise<ChunkReadResult> | undefined;
}

async function runDrainLoop(
  source: DrainableChunkSource,
  reason: unknown,
  budget: DrainBudget,
): Promise<DrainOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlineAt = globalThis.performance.now() + budget.maxMs;
  const deadline = new Promise<ReadStep>(resolve => {
    timer = setTimeout(() => {
      resolve(TIMEOUT_STEP);
    }, budget.maxMs);
    unrefTimer(timer);
  });
  let pending = budget.pendingRead;
  let drained = 0;
  try {
    for (;;) {
      const read = pending ?? invokeNext(source);
      pending = undefined;
      const step = await Promise.race([observeRead(read), deadline]);
      if (step.kind === 'timeout') {
        await safeAbort(source, reason);
        return 'timeout';
      }
      if (step.kind === 'error') {
        await safeAbort(source, reason);
        return 'error';
      }
      if (step.result.done === true) {
        safeRelease(source);
        return 'eof';
      }
      drained += step.result.value.byteLength;
      if (drained > budget.maxBytes) {
        await safeAbort(source, reason);
        return 'limit';
      }
      if (globalThis.performance.now() >= deadlineAt) {
        await safeAbort(source, reason);
        return 'timeout';
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Speculatively discards remaining chunks from `source` within both a byte cap and a time cap so an
 * HTTP/1.1 keep-alive connection can return cleanly to its pool when a short response is closed
 * before its body finishes arriving (TRANSPORT-25).
 *
 * When the byte cap is exceeded, the time cap expires, or a read fails, `source.abort(reason)` is
 * invoked immediately and any read/abort error is swallowed so `close()` stays non-throwing and
 * bounded.
 *
 * @param source - the pull-based native response body source.
 * @param reason - optional cancel reason forwarded to `source.abort` if draining stops early.
 * @param options - optional byte/time bounds, declared content length, and in-flight read promise.
 * @returns why draining stopped (`'eof'`, `'limit'`, `'timeout'`, or `'error'`).
 *
 * @internal
 */
export async function drainBounded(
  source: DrainableChunkSource,
  reason?: unknown,
  options?: BoundedDrainOptions,
): Promise<DrainOutcome> {
  const maxBytes = options?.maxBytes ?? DEFAULT_DRAIN_MAX_BYTES;
  const maxMs = options?.maxMs ?? DEFAULT_DRAIN_MAX_MS;
  if (maxMs <= 0) {
    options?.pendingRead?.catch(() => undefined);
    await safeAbort(source, reason);
    return 'timeout';
  }
  if (
    maxBytes < 0 ||
    (options?.contentLength !== undefined && options.contentLength > maxBytes)
  ) {
    options?.pendingRead?.catch(() => undefined);
    await safeAbort(source, reason);
    return 'limit';
  }
  return runDrainLoop(source, reason, {
    maxBytes,
    maxMs,
    pendingRead: options?.pendingRead,
  });
}

/**
 * Adapts a native WHATWG `ReadableStream<Uint8Array>` (such as `fetchResponse.body`) into a single-
 * reader {@link DrainableChunkSource} for {@link toDrainableStream}.
 *
 * @param stream - the underlying native response body stream.
 * @returns a chunk source that acquires at most one reader and releases or cancels it cleanly.
 *
 * @internal
 */
export function fromReadableStream(
  stream: ReadableStream<Uint8Array>,
): DrainableChunkSource {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return {
    next: () => {
      reader ??= stream.getReader();
      return reader.read();
    },
    abort: async (reason: unknown) => {
      const active = reader;
      reader = undefined;
      if (active !== undefined) {
        try {
          await active.cancel(reason);
        } finally {
          active.releaseLock();
        }
        return;
      }
      await stream.cancel(reason);
    },
    release: () => {
      const active = reader;
      reader = undefined;
      active?.releaseLock();
    },
  };
}

/**
 * Wraps a {@link DrainableChunkSource} in a demand-driven `ReadableStream<Uint8Array>` whose
 * `cancel()` performs a bounded drain ({@link drainBounded}) before tearing down the underlying
 * body (TRANSPORT-25).
 *
 * Uses `highWaterMark: 0` so no chunk is pulled until a consumer actually reads, and coordinates
 * any in-flight `pull()` with a concurrent `cancel()` so only one read is ever active against the
 * underlying source.
 *
 * @param source - the native chunk source to expose.
 * @param options - optional drain bounds and declared `Content-Length` hint.
 * @returns a demand-driven web stream ready to attach to `Response.body`.
 *
 * @internal
 */
export function toDrainableStream(
  source: DrainableChunkSource,
  options?: BoundedDrainOptions,
): ReadableStream<Uint8Array> {
  let ended = false;
  let cancelled = false;
  let bytesConsumed = 0;
  let pendingRead: Promise<ChunkReadResult> | undefined;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let read: Promise<ChunkReadResult> | undefined;
        try {
          read = source.next();
          pendingRead = read;
          const result = await read;
          if (pendingRead === read) pendingRead = undefined;
          if (cancelled) return;
          if (result.done === true) {
            ended = true;
            safeRelease(source);
            controller.close();
            return;
          }
          bytesConsumed += result.value.byteLength;
          controller.enqueue(result.value);
        } catch (error) {
          if (read !== undefined && pendingRead === read)
            pendingRead = undefined;
          if (cancelled) return;
          ended = true;
          safeRelease(source);
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
        const inflight = pendingRead;
        pendingRead = undefined;
        if (ended) return;
        ended = true;
        await drainBounded(source, reason, {
          maxBytes: options?.maxBytes,
          maxMs: options?.maxMs,
          // Only skip draining on declared Content-Length when nothing has been read yet: after
          // partial consumption the remaining tail may fit within maxBytes.
          contentLength:
            bytesConsumed === 0 ? options?.contentLength : undefined,
          pendingRead: inflight,
        });
      },
    },
    {highWaterMark: 0},
  );
}
