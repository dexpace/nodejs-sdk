// SPDX-License-Identifier: MIT
// packages/core/src/sse/parser.ts
import {makeSseEvent, type SseEvent} from './event.js';
import {SSE_END, SseLineReader} from './line-reader.js';

/**
 * The documented cap for `retry` (SSE-11).
 *
 * `SSE-11` requires a port to pick a cap and reject beyond it "rather than wrap." In JavaScript the wrapping
 * hazard is silent rounding, not overflow: past 2^53−1 an integer literal no longer round-trips, so a larger
 * value would parse to a *different* number than the server sent. Reject instead.
 */
const MAX_RETRY_MS = Number.MAX_SAFE_INTEGER;

/** Options for configuring {@link SseParser}. @internal */
export interface SseParserOptions {
  readonly maxLineBytes?: number | undefined;
}

interface BlockState {
  id: string | undefined;
  event: string | undefined;
  data: string[];
  comment: string | undefined;
  retryMs: number | undefined;
  sawAnyField: boolean;
}

function emptyBlock(): BlockState {
  return {
    id: undefined,
    event: undefined,
    data: [],
    comment: undefined,
    retryMs: undefined,
    sawAnyField: false,
  };
}

/**
 * The WHATWG SSE line/field grammar as a synchronous chunk-fed state machine (SSE-1, SSE-3–SSE-16).
 *
 * A class rather than a generator, for two reasons the spec forces: SSE-15 requires the end sentinel to stay
 * stable across repeated pulls, and SSE-16 requires exactly one piece of state (BOM-consumed) to persist while
 * the last-event-id explicitly does **not**. Driving it with byte chunks rather than owning a source also
 * guarantees SSE-17 by construction; ownership is introduced one layer up, by the stream facade.
 *
 * Deliberately deviates from strict WHATWG in three ways the spec mandates replicating: comments are exposed,
 * dispatch is permissive (any field set emits), and a pending block dispatches at EOF without a blank line.
 *
 * @internal
 */
export class SseParser {
  readonly #lines: SseLineReader;
  #block = emptyBlock();
  #ended = false;

  constructor(options?: SseParserOptions) {
    this.#lines = new SseLineReader(options?.maxLineBytes);
  }

  /**
   * Queue a chunk of bytes for synchronous event extraction. Empty chunks are skipped (#148).
   *
   * Callers driving `nextEvent()` directly must drain the previous chunk to `undefined` before calling
   * `feed()` again.
   */
  feed(chunk: Uint8Array): void {
    if (this.#ended) return;
    this.#lines.feed(chunk);
  }

  /** Signal end of stream so any pending block dispatches at EOF (SSE-14). */
  finish(): void {
    this.#lines.finish();
  }

  /**
   * Extract the next event synchronously from buffered input.
   * Returns `undefined` when more bytes are needed, or `SSE_END` once exhausted (SSE-15).
   */
  nextEvent(): SseEvent | typeof SSE_END | undefined {
    if (this.#ended) return SSE_END;

    for (;;) {
      let line: string | typeof SSE_END | undefined;
      try {
        line = this.#lines.nextLine();
      } catch (e: unknown) {
        this.#ended = true;
        this.#block = emptyBlock();
        throw e;
      }

      if (line === undefined) return undefined;

      if (line === SSE_END) {
        this.#ended = true;
        // SSE-14: a pending block dispatches at EOF even with no terminating blank line.
        return this.#block.sawAnyField ? this.#dispatch() : SSE_END;
      }

      if (line === '') {
        // SSE-1: the dispatch boundary. SSE-13: a block with no field set is skipped, not emitted.
        if (this.#block.sawAnyField) return this.#dispatch();
        this.#block = emptyBlock();
        continue;
      }

      this.#consumeLine(line);
    }
  }

  /** Feed `chunk` and synchronously return every event it completes. */
  push(chunk: Uint8Array): SseEvent[] {
    this.feed(chunk);
    const events: SseEvent[] = [];
    for (;;) {
      const event = this.nextEvent();
      if (event === undefined || event === SSE_END) return events;
      events.push(event);
    }
  }

  /** Signal EOF and synchronously return any trailing event dispatched at end-of-stream (SSE-14, SSE-15). */
  end(): SseEvent[] {
    this.finish();
    const events: SseEvent[] = [];
    for (;;) {
      const event = this.nextEvent();
      if (event === undefined || event === SSE_END) return events;
      events.push(event);
    }
  }

  #dispatch(): SseEvent {
    const block = this.#block;
    this.#block = emptyBlock();
    return makeSseEvent({
      id: block.id,
      event: block.event,
      data: block.data,
      comment: block.comment,
      retryMs: block.retryMs,
    });
  }

  #consumeLine(line: string): void {
    if (line.startsWith(':')) {
      // SSE-6: a comment. Latest-wins, and it counts as a field seen, so a comment-only block dispatches.
      this.#block.comment = stripOneLeadingSpace(line.slice(1));
      this.#block.sawAnyField = true;
      return;
    }

    // SSE-3: split at the FIRST colon. No colon → the whole line is the name with an empty value.
    const colon = line.indexOf(':');
    const name = colon === -1 ? line : line.slice(0, colon);
    const rawValue = colon === -1 ? '' : line.slice(colon + 1);
    const value = stripOneLeadingSpace(rawValue);

    switch (name) {
      case 'data':
        this.#block.data.push(value);
        this.#block.sawAnyField = true;
        return;
      case 'event':
        this.#block.event = value;
        this.#block.sawAnyField = true;
        return;
      case 'id':
        // SSE-9: an id containing NUL is ignored ENTIRELY — it does not set the id, does not count as a field
        // seen, and does not overwrite a valid id already seen in this block.
        if (!value.includes('\u0000')) {
          this.#block.id = value;
          this.#block.sawAnyField = true;
        }
        return;
      case 'retry': {
        const parsed = parseRetry(value);
        if (parsed !== undefined) {
          this.#block.retryMs = parsed;
          this.#block.sawAnyField = true;
        }
        return;
      }
      default:
        // SSE-7: any other field name is silently discarded — no state, no dispatch.
        return;
    }
  }
}

/** SSE-5: strip exactly one leading U+0020 if present; further leading spaces are content. */
function stripOneLeadingSpace(value: string): string {
  return value.startsWith(' ') ? value.slice(1) : value;
}

/** SSE-11: accept only all-ASCII-digit values within the documented cap; anything else is ignored. */
function parseRetry(value: string): number | undefined {
  if (value.length === 0 || !/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= MAX_RETRY_MS
    ? parsed
    : undefined;
}
