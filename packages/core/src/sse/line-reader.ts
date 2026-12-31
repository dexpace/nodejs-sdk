// SPDX-License-Identifier: MIT
// packages/core/src/sse/line-reader.ts
import {DexpaceError} from '../http/errors.js';
import {invariant} from '../invariant.js';

/** End-of-stream sentinel. A symbol, not `undefined`, so an empty line (`''`) is never mistaken for the end. @internal */
export const SSE_END: unique symbol = Symbol('sse-end-of-stream');

/**
 * Raised only when a caller opted into `maxLineBytes` and a line exceeded it (SSE-19).
 *
 * `DexpaceError`'s constructor already sets `name` from `new.target`, so no subclass restates it.
 *
 * @public
 */
export class SseLineTooLongError extends DexpaceError {
  /** The configured cap, as a field so a log aggregator indexes it without parsing the message. */
  readonly limitBytes: number;

  constructor(limitBytes: number, options?: ErrorOptions) {
    super(
      `SSE line exceeded the configured maximum of ${String(limitBytes)} bytes`,
      options,
    );
    this.limitBytes = limitBytes;
  }
}

const LF = 0x0a;
const CR = 0x0d;
const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);
const EMPTY_BYTES = new Uint8Array(0);

/**
 * Splits a stream of byte chunks synchronously into SSE lines (SSE-2, SSE-12, SSE-14, SSE-19).
 *
 * Scanning chunks synchronously avoids per-byte promise allocation while preserving pull-based laziness:
 * `nextLine()` advances a cursor through the active chunk one line at a time and returns `undefined` once
 * the chunk is exhausted so the caller fetches the next chunk only on demand.
 *
 * The awkward boundaries are a leading UTF-8 BOM (`EF BB BF`) and a CRLF (`\r\n`) split across chunks.
 * `#bomMatched` tracks how many leading BOM bytes have matched so a non-BOM prefix is restored into the
 * first line without consuming it prematurely; `#pendingCr` remembers a trailing `\r` at chunk end so a
 * leading `\n` in the next chunk is swallowed as the second half of one terminator.
 *
 * Does **not** own or close any upstream source (SSE-17). Lifecycle belongs to the facade.
 *
 * @internal
 */
export class SseLineReader {
  readonly #maxLineBytes: number | undefined;
  readonly #decoder = new TextDecoder('utf-8', {ignoreBOM: true});
  readonly #carryChunks: Uint8Array[] = [];
  #carryLength = 0;
  #chunk: Uint8Array | undefined;
  #offset = 0;
  #bomResolved = false;
  #bomMatched = 0;
  #pendingCr = false;
  #finishing = false;
  #ended = false;

  constructor(maxLineBytes?: number) {
    invariant(
      maxLineBytes === undefined ||
        (Number.isSafeInteger(maxLineBytes) && maxLineBytes > 0),
      `maxLineBytes must be a positive safe integer when set, got ${String(maxLineBytes)}`,
    );
    this.#maxLineBytes = maxLineBytes;
  }

  /**
   * Queue a chunk for synchronous line extraction. Empty chunks carry no bytes and are skipped.
   *
   * Callers driving `nextLine()` directly must drain the previous chunk to `undefined` before calling
   * `feed()` again.
   */
  feed(chunk: Uint8Array): void {
    if (this.#ended || this.#finishing || chunk.length === 0) return;
    invariant(
      this.#chunk === undefined,
      'previous chunk must be drained before feeding the next chunk',
    );
    this.#chunk = chunk;
    this.#offset = 0;
  }

  /** Signal end of input so `nextLine()` flushes any trailing unterminated line and then emits `SSE_END`. */
  finish(): void {
    this.#finishing = true;
  }

  /**
   * Extract the next line synchronously from buffered input, returning `undefined` when more bytes are
   * needed, or `SSE_END` once end-of-stream has been reached (stable across repeated calls).
   */
  nextLine(): string | typeof SSE_END | undefined {
    if (this.#ended) return SSE_END;

    if (this.#chunk !== undefined) {
      const line = this.#nextLineFromChunk(this.#chunk);
      if (line !== undefined) return line;
    }

    if (!this.#finishing) return undefined;
    return this.#flushEof();
  }

  /** Feed `chunk` and return every complete line it terminates. */
  push(chunk: Uint8Array): string[] {
    this.feed(chunk);
    const lines: string[] = [];
    for (;;) {
      const line = this.nextLine();
      if (line === undefined || line === SSE_END) return lines;
      lines.push(line);
    }
  }

  /** Signal end of input and return any trailing unterminated line (SSE-14). */
  end(): string[] {
    this.finish();
    const lines: string[] = [];
    for (;;) {
      const line = this.nextLine();
      if (line === undefined || line === SSE_END) return lines;
      lines.push(line);
    }
  }

  #nextLineFromChunk(chunk: Uint8Array): string | undefined {
    if (!this.#bomResolved && !this.#resolveBom(chunk)) {
      this.#chunk = undefined;
      this.#offset = 0;
      return undefined;
    }

    if (this.#pendingCr) {
      this.#pendingCr = false;
      // The CR already terminated the previous line. An LF immediately after it is the second half of a
      // CRLF and is swallowed; anything else begins this line.
      if (chunk[this.#offset] === LF) {
        this.#offset += 1;
        if (this.#offset >= chunk.length) {
          this.#chunk = undefined;
          this.#offset = 0;
          return undefined;
        }
      }
    }

    return this.#scanLine(chunk);
  }

  /**
   * Consume one leading UTF-8 BOM if present, leaving a non-BOM prefix intact (SSE-12).
   * Returns `true` when bytes remain in `chunk` for line scanning, `false` when `chunk` is exhausted.
   */
  #resolveBom(chunk: Uint8Array): boolean {
    while (this.#offset < chunk.length) {
      if (chunk[this.#offset] === BOM[this.#bomMatched]) {
        this.#bomMatched += 1;
        this.#offset += 1;
        if (this.#bomMatched === BOM.length) {
          this.#bomResolved = true;
          return this.#offset < chunk.length;
        }
      } else {
        this.#bomResolved = true;
        if (this.#bomMatched > 0) {
          const matched = this.#bomMatched;
          this.#bomMatched = 0;
          this.#appendCarry(BOM.subarray(0, matched));
        }
        return true;
      }
    }
    return false;
  }

  #scanLine(chunk: Uint8Array): string | undefined {
    const lineStart = this.#offset;
    const scanEnd =
      this.#maxLineBytes === undefined
        ? chunk.length
        : Math.min(
            chunk.length,
            lineStart + (this.#maxLineBytes - this.#carryLength) + 1,
          );

    for (let i = lineStart; i < scanEnd; i += 1) {
      const byte = chunk[i];
      if (byte === LF || byte === CR) {
        return this.#completeLine(chunk, i);
      }
    }

    const scanned = scanEnd - lineStart;
    if (
      this.#maxLineBytes !== undefined &&
      this.#carryLength + scanned > this.#maxLineBytes
    ) {
      this.#failLineTooLong();
    }

    if (scanned > 0) {
      this.#carryChunks.push(chunk.slice(lineStart));
      this.#carryLength += scanned;
    }
    this.#chunk = undefined;
    this.#offset = 0;
    return undefined;
  }

  #completeLine(chunk: Uint8Array, terminatorAt: number): string {
    const lineStart = this.#offset;
    const isCr = chunk[terminatorAt] === CR;
    let nextOffset = terminatorAt + 1;

    if (isCr) {
      if (nextOffset < chunk.length) {
        if (chunk[nextOffset] === LF) nextOffset += 1;
      } else {
        this.#pendingCr = true;
      }
    }

    if (nextOffset >= chunk.length) {
      this.#chunk = undefined;
      this.#offset = 0;
    } else {
      this.#offset = nextOffset;
    }

    return this.#decodeLine(chunk.subarray(lineStart, terminatorAt));
  }

  #flushEof(): string | typeof SSE_END {
    if (!this.#bomResolved) {
      this.#bomResolved = true;
      if (this.#bomMatched > 0) {
        const matched = this.#bomMatched;
        this.#bomMatched = 0;
        this.#appendCarry(BOM.subarray(0, matched));
      }
    }
    // A held CR already terminated its own line on the previous call, so it contributes nothing here —
    // in particular a stream ending `\r\n` must not emit a trailing empty line for the swallowed LF.
    this.#pendingCr = false;
    this.#ended = true;
    // SSE-14: a final line with no terminator is returned as content; an empty tail is simply the end.
    return this.#carryLength === 0 ? SSE_END : this.#decodeLine(EMPTY_BYTES);
  }

  #appendCarry(bytes: Uint8Array): void {
    if (
      this.#maxLineBytes !== undefined &&
      this.#carryLength + bytes.length > this.#maxLineBytes
    ) {
      this.#failLineTooLong();
    }
    this.#carryChunks.push(bytes.slice());
    this.#carryLength += bytes.length;
  }

  #decodeLine(tail: Uint8Array): string {
    if (this.#carryLength === 0) {
      return tail.length === 0 ? '' : this.#decoder.decode(tail);
    }

    const single = this.#carryChunks[0];
    if (
      tail.length === 0 &&
      this.#carryChunks.length === 1 &&
      single !== undefined
    ) {
      this.#carryChunks.length = 0;
      this.#carryLength = 0;
      return this.#decoder.decode(single);
    }

    const combined = new Uint8Array(this.#carryLength + tail.length);
    let pos = 0;
    for (const part of this.#carryChunks) {
      combined.set(part, pos);
      pos += part.length;
    }
    if (tail.length > 0) combined.set(tail, pos);
    this.#carryChunks.length = 0;
    this.#carryLength = 0;
    return this.#decoder.decode(combined);
  }

  #failLineTooLong(): never {
    const limit = this.#maxLineBytes;
    invariant(
      limit !== undefined,
      'line length exceeded without a configured limit',
    );
    this.#ended = true;
    this.#chunk = undefined;
    this.#offset = 0;
    this.#carryChunks.length = 0;
    this.#carryLength = 0;
    throw new SseLineTooLongError(limit);
  }
}
