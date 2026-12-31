// SPDX-License-Identifier: MIT
// packages/transport-shared/src/body-pump.ts
import {
  EndOfStreamError,
  TransportFailureError,
  type Body,
} from '@dexpace/core';

/**
 * A streaming request body in flight: the stream to hand the native client, the producer's own
 * settlement, and the teardown an abandoned send owes it (TRANSPORT-19).
 *
 * @internal
 */
export interface BodyPump {
  /** The bytes `writeTo` produces, ready to hand to the native client. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Settles when the producer finishes; rejects with whatever `writeTo` raised. */
  readonly done: Promise<void>;
  /** Idempotent teardown: aborts the producer and resolves once it has actually unwound. */
  abandon(cause: unknown): Promise<void>;
}

/**
 * Optional hooks for {@link pumpBody}.
 *
 * @internal
 */
export interface PumpBodyOptions {
  /**
   * Invoked synchronously when the producer fails (and the pump has not been abandoned), before the
   * underlying stream is aborted. Lets a transport abort its native dispatch signal first so Bun
   * 1.3.14's `fetch` does not leak an unhandled rejection from an active read on an errored
   * `ReadableStream`.
   */
  readonly onProducerError?: ((error: unknown) => void) | undefined;
}

/** Whether `contentLength` is a known non-negative byte count (BODY-35). */
function isKnownContentLength(contentLength: number): boolean {
  return Number.isSafeInteger(contentLength) && contentLength >= 0;
}

/**
 * The sink handed to `writeTo`, interposed rather than passing the `TransformStream`'s own writable
 * straight through. Closing belongs to whoever created the stream (BODY-8), and the two conventions
 * in this tree disagree: every `@dexpace/core` body closes the sink it was given, while
 * `@dexpace/body-file`'s deliberately does not. Owning `close` here terminates the request body
 * exactly once for both shapes — handing over the raw writable would either double-close (a
 * `TypeError` that surfaces as a failed send) or never close at all (the native client waiting
 * forever on a stream that never ends).
 *
 * When `enforceLength` is true, also refuses any chunk that would exceed `declared` before writing
 * it and verifies the final byte count on completion (BODY-35, HTTP-39/BODY-10), so a custom `Body`
 * that disagrees with its declared `contentLength` fails consistently on every runtime rather than
 * hanging or truncating on the wire.
 */
function createCheckedSink(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  declared: number,
  enforceLength: boolean,
): {
  readonly sink: WritableStream<Uint8Array>;
  verifyComplete(): void;
} {
  let written = 0;
  let overrun: EndOfStreamError | undefined;
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      if (enforceLength && written + chunk.byteLength > declared) {
        overrun = new EndOfStreamError(written + chunk.byteLength, declared);
        throw overrun;
      }
      if (chunk.byteLength === 0) return;
      written += chunk.byteLength;
      return writer.write(chunk);
    },
    close: () => undefined,
    abort: () => undefined,
  });
  return {
    sink,
    verifyComplete(): void {
      if (overrun !== undefined) throw overrun;
      if (enforceLength && written !== declared) {
        throw new EndOfStreamError(written, declared);
      }
    },
  };
}

/**
 * Starts `body`'s producer against a fresh `TransformStream` and returns the read end.
 *
 * The returned `done` is retained, never floating: a `writeTo` rejection must fail the send rather
 * than leave the native client waiting on a stream that never closes.
 *
 * @param body - the body to stream; written exactly once (TRANSPORT-17).
 * @param options - optional producer hooks.
 * @returns the read end, the producer's settlement, and its teardown.
 *
 * @internal
 */
export function pumpBody(body: Body, options: PumpBodyOptions = {}): BodyPump {
  const declared = body.contentLength;
  const enforceLength = isKnownContentLength(declared);
  const {readable, writable} = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const checked = createCheckedSink(writer, declared, enforceLength);
  const state = {abandoned: false};
  const done = (async () => {
    try {
      await body.writeTo(checked.sink);
      checked.verifyComplete();
    } catch (error) {
      if (!state.abandoned) options.onProducerError?.(error);
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
    await writer.close();
  })();
  return {
    readable,
    done,
    abandon: async (cause: unknown) => {
      state.abandoned = true;
      // `abort` is idempotent, satisfying TRANSPORT-19's idempotent-teardown clause; awaiting the
      // producer with its rejection swallowed guarantees it has unwound before `send()` returns.
      await writer.abort(cause).catch(() => undefined);
      await done.catch(() => undefined);
    },
  };
}

/**
 * A promise that rejects when `done` rejects and otherwise never settles, for racing a pending
 * dispatch against its own request-body producer.
 *
 * Racing is not the only reason to call this, and on the delivery path it is not even the main one:
 * `Promise.race` attaches a handler to `done` that outlives the race, so a producer that fails
 * *after* the native client already delivered a response is an observed rejection rather than an
 * unhandled one. Without it that late rejection reaches Node's default `unhandledRejection` policy
 * and takes the process down — the exact hazard SEAM-30 names, arriving from the request side.
 *
 * The rejection is classified **here**, as the retryable `TransportFailureError` both transports
 * already reported for it, and not left raw for the caller's catch to guess at. A body that could
 * not be written is a failure of this layer, and the catch that receives it is the one that also
 * receives the *native* client's rejections — which since audit #67 / #82 go through a table that
 * can call a bare `TypeError` a permanent misconfiguration. A producer that happened to throw one
 * would have been read as the wire refusing the request. Classifying at the source is what
 * `prepareBody`'s buffered branch already does with the same failure.
 *
 * @param done - the producer settlement from {@link pumpBody}, or `undefined` when the body was not
 *   streamed.
 * @returns a promise that rejects with the producer's failure, wrapped, and never resolves.
 *
 * @internal
 */
export function producerFailure(
  done: Promise<void> | undefined,
): Promise<never> {
  if (done === undefined) return new Promise<never>(() => undefined);
  return done.then(
    // A producer *success* says nothing about the response, so only the failure is carried onward.
    () => new Promise<never>(() => undefined),
    (cause: unknown) => {
      throw new TransportFailureError(
        cause instanceof Error
          ? cause.message
          : 'request body could not be written',
        {cause},
      );
    },
  );
}

/**
 * Collects `body` into one contiguous buffer, for the small-and-replayable case both transports
 * prefer over a streamed request body.
 *
 * The `Uint8Array<ArrayBuffer>` return type is load-bearing, not decoration: `BodyInit` accepts
 * `ArrayBufferView<ArrayBuffer>` but not the `ArrayBufferLike`-backed default, which may be a
 * `SharedArrayBuffer`. This always allocates a fresh, non-shared buffer, so it says so.
 *
 * When `body.contentLength` is a known non-negative safe integer, verifies the written byte count
 * matches `body.contentLength` and refuses an overrunning chunk before buffering it (BODY-35).
 *
 * @param body - the body to write.
 * @returns every byte the body produced, in order.
 *
 * @internal
 */
export async function materializeBody(
  body: Body,
): Promise<Uint8Array<ArrayBuffer>> {
  // Chunks are retained by reference until the merge below, which relies on the Web Streams
  // convention that a chunk passed to `write()` belongs to the sink. Every `Body` in this tree
  // allocates per chunk (`node:fs` read streams included); a producer that wrote views over one
  // reused scratch buffer would need a copy here instead.
  const declared = body.contentLength;
  const enforceLength = isKnownContentLength(declared);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overrun: EndOfStreamError | undefined;
  await body.writeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        if (enforceLength && total + chunk.byteLength > declared) {
          overrun = new EndOfStreamError(total + chunk.byteLength, declared);
          throw overrun;
        }
        chunks.push(chunk);
        total += chunk.byteLength;
      },
    }),
  );
  if (overrun !== undefined) throw overrun;
  if (enforceLength && total !== declared) {
    throw new EndOfStreamError(total, declared);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Whether a body is small enough and replayable enough to materialize rather than stream. Streaming
 * request bodies still carry `duplex: 'half'` corner cases in some `fetch` implementations, so the
 * buffered path is the default wherever it is available.
 *
 * @param body - the body to classify.
 * @param maxBytes - the inclusive upper bound on a materializable body's declared length.
 * @returns `true` when {@link materializeBody} should be used instead of {@link pumpBody}.
 *
 * @internal
 */
export function isMaterializable(body: Body, maxBytes: number): boolean {
  return (
    body.replayable &&
    isKnownContentLength(body.contentLength) &&
    body.contentLength <= maxBytes
  );
}
