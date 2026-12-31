// SPDX-License-Identifier: MIT
// packages/transport-shared/src/response-body-stream.ts
import {DexpaceError, TransportFailureError} from '@dexpace/core';

const DEFAULT_BODY_READ_ERROR = 'response body could not be read';

/**
 * Builds a diagnostic message for a body-read failure: the native error's message, plus its
 * immediate `Error` cause's message when the outer message is generic (such as Node `fetch`'s
 * `TypeError: terminated` wrapping `SocketError: other side closed`).
 */
function describeBodyReadError(
  error: unknown,
  fallbackMessage: string,
): string {
  if (!(error instanceof Error)) return fallbackMessage;
  const {cause} = error;
  if (cause instanceof Error && cause.message.length > 0) {
    if (error.message.length === 0) return cause.message;
    if (!error.message.includes(cause.message)) {
      return `${error.message}: ${cause.message}`;
    }
  }
  return error.message.length > 0 ? error.message : fallbackMessage;
}

/**
 * Maps a native mid-body read failure onto the SDK's error vocabulary (SERDE-12, TRANSPORT-20).
 *
 * By the time a response body is being read, the request has already been dispatched and headers
 * have been received, so any native failure reading the body is a transport I/O failure
 * (`TransportFailureError`) with the native error preserved as `cause`. An error that already
 * descends from `DexpaceError` is returned unchanged rather than double-wrapped.
 *
 * @param error - whatever the underlying response stream rejected with.
 * @param fallbackMessage - message used when `error` is not an `Error` or has an empty message.
 * @returns a typed SDK error; never double-wraps an existing `DexpaceError`.
 *
 * @internal
 */
export function toBodyReadFailure(
  error: unknown,
  fallbackMessage = DEFAULT_BODY_READ_ERROR,
): DexpaceError {
  if (error instanceof DexpaceError) return error;
  return new TransportFailureError(
    describeBodyReadError(error, fallbackMessage),
    {cause: error},
  );
}

function releaseReaderQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
  try {
    reader.releaseLock();
  } catch {
    // Bun 1.3.14 can throw `TypeError: undefined is not a function` from `releaseLock()` on a
    // native `fetch` stream whose socket closed after delivering a partial chunk. The underlying
    // stream is private to this wrapper and already finished, so releasing is best-effort.
  }
}

async function isStoredStreamError(
  stream: ReadableStream<Uint8Array>,
  error: unknown,
): Promise<boolean> {
  if (stream.locked || typeof stream.getReader !== 'function') return false;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    return false;
  }
  const closed = reader.closed;
  releaseReaderQuietly(reader);
  try {
    await closed;
    return false;
  } catch (stored: unknown) {
    return stored === error;
  }
}

async function cancelActiveReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: unknown,
  fallbackMessage: string,
): Promise<void> {
  let storedError: {readonly error: unknown} | undefined;
  const closedObserved = reader.closed.then(
    () => undefined,
    (error: unknown) => {
      storedError = {error};
    },
  );
  let cancelFailure: {readonly error: unknown} | undefined;
  try {
    await reader.cancel(reason);
  } catch (error: unknown) {
    cancelFailure = {error};
  } finally {
    releaseReaderQuietly(reader);
  }
  await closedObserved;
  if (
    cancelFailure !== undefined &&
    (storedError === undefined || cancelFailure.error !== storedError.error)
  ) {
    throw toBodyReadFailure(cancelFailure.error, fallbackMessage);
  }
}

/**
 * Wraps a native `ReadableStream<Uint8Array>` so every mid-body read failure surfaces as a
 * `TransportFailureError` (preserving the native error as `cause`) instead of a runtime-specific
 * error such as `TypeError: terminated` (Node `fetch`) or `Error [ECONNRESET]` (Bun).
 *
 * Pull-driven with `highWaterMark: 0` (TRANSPORT-25): the underlying reader is neither acquired nor
 * pulled until the consumer demands bytes, so closing an unread response cancels the native stream
 * directly without eager read-ahead. Cancelling a native stream that has already errored swallows
 * the repeated stored error rather than reporting it as a second teardown failure.
 *
 * @param source - the native response body stream.
 * @param fallbackMessage - message used when a native rejection is not an `Error` or has an empty message.
 * @returns a pull-driven `ReadableStream<Uint8Array>` whose read failures are mapped into `DexpaceError`.
 *
 * @internal
 */
export function wrapResponseBodyStream(
  source: ReadableStream<Uint8Array>,
  fallbackMessage = DEFAULT_BODY_READ_ERROR,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;
  const isCancelled = (): boolean => cancelled;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        if (isCancelled()) return;
        const current = (reader ??= source.getReader());
        let result: Awaited<ReturnType<typeof current.read>>;
        try {
          result = await current.read();
        } catch (error: unknown) {
          if (reader === current) {
            reader = undefined;
            releaseReaderQuietly(current);
          }
          if (isCancelled()) return;
          controller.error(toBodyReadFailure(error, fallbackMessage));
          return;
        }
        if (isCancelled()) return;
        if (result.done) {
          if (reader === current) {
            reader = undefined;
            releaseReaderQuietly(current);
          }
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      },
      async cancel(reason): Promise<void> {
        cancelled = true;
        const active = reader;
        reader = undefined;
        if (active !== undefined) {
          await cancelActiveReader(active, reason, fallbackMessage);
          return;
        }
        try {
          await source.cancel(reason);
        } catch (error: unknown) {
          if (await isStoredStreamError(source, error)) return;
          throw toBodyReadFailure(error, fallbackMessage);
        }
      },
    },
    {highWaterMark: 0},
  );
}
