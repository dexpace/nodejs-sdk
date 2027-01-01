// SPDX-License-Identifier: MIT
// packages/core/src/body/body.ts

/**
 * The core domain interface for HTTP message bodies.
 *
 * @public
 */
export interface Body {
  /**
   * The discriminant that narrows this interface to a concrete variant, per the styleguide's
   * discriminated-union-over-independent-classes pattern -- there is deliberately no base class.
   */
  readonly kind:
    | 'byte-array'
    | 'string'
    | 'stream'
    | 'form-urlencoded'
    | 'multipart'
    | 'file';
  /**
   * The media type to send as `Content-Type`, or `undefined` when the body declares none.
   *
   * Absence is `undefined`, never `null`, matching the domain model everywhere else.
   */
  readonly mediaType: string | undefined;
  /**
   * The exact byte count `writeTo` will emit, or `-1` when it is not known ahead of the write
   * (BODY-35). When known, it must never disagree with the bytes `writeTo` actually writes —
   * `StreamBody` and `MultipartBody` enforce that invariant, and transports consult it when
   * deciding whether to materialize a small replayable body (for which the native client emits
   * `Content-Length`). Streamed bodies are framed chunked by the shipped transports without
   * stamping `contentLength` into `Content-Length`.
   */
  readonly contentLength: number;
  /**
   * Whether writing more than once yields byte-for-byte identical output (BODY-4/BODY-5).
   *
   * Consulted by Phase 5's retry, redirect, and auth steps before re-sending a request; a
   * single-use body must be run through `materialize` first.
   */
  readonly replayable: boolean;
  /**
   * Writes the body once into `sink`, closing it on success and aborting it on failure so a partially
   * written body is never signalled to the transport as a complete one.
   *
   * @param sink - the destination. The body owns closing it -- the caller only supplies it -- and
   * aborts it rather than closing it when the write fails, so a truncated payload is never signalled
   * downstream as a complete one.
   * @throws ConsumedBodyError when a single-use body is written a second time (BODY-3).
   * @throws EndOfStreamError when a stream body's byte count disagrees with its declared
   * `contentLength` (HTTP-39/BODY-10).
   */
  writeTo(sink: WritableStream<Uint8Array>): Promise<void>;
}

/**
 * The structural recognition contract a transport narrows on (`body.kind === 'file'`) to dispatch a
 * file-specific send path (TRANSPORT-28). Type-only — `\@dexpace/core` never constructs one; the concrete
 * factory lives in `\@dexpace/body-file`, which can depend on `node:fs` precisely because it is not core.
 *
 * @public
 */
export interface FileBodyDescriptor extends Body {
  readonly kind: 'file';
  readonly path: string;
  readonly start: number;
  readonly count: number;
}
