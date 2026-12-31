// SPDX-License-Identifier: MIT
// packages/core/src/sse/parser.property.test.ts
// Exercises: SSE-1..SSE-16 round-trip and split-point invariance across arbitrary chunk boundaries and
// interleaved empty chunks (#126, #148).
import {test} from 'bun:test';
import fc from 'fast-check';
import {type SseEvent, sseEventsEqual} from './event.js';
import {SseParser} from './parser.js';

const encoder = new TextEncoder();

/** Text with no CR, LF, or NUL — the characters that would change framing or trigger SSE-9. */
const safeText = fc
  .stringMatching(/^[ -~]{0,20}$/)
  .filter(s => !s.includes('\u0000'));

const eolArb = fc.constantFrom('\n', '\r', '\r\n');

const fieldLineArb = fc.oneof(
  fc.constant(''),
  fc.constant(':keep-alive'),
  fc.constant(':  spaced comment'),
  fc.constant('data: hello ü 😀 日本語'),
  fc.constant('data: a\uFEFFb'),
  fc.constant('data:'),
  fc.constant('data'),
  fc.constant('event: update'),
  fc.constant('event:'),
  fc.constant('id: 42'),
  fc.constant('id: bad\u0000id'),
  fc.constant('retry: 1500'),
  fc.constant('retry: invalid'),
  fc.constant('unknown: ignored'),
  safeText.map(s => `data: ${s}`),
);

function parseChunks(chunks: readonly Uint8Array[]): SseEvent[] {
  const parser = new SseParser();
  const events: SseEvent[] = [];
  for (const chunk of chunks) {
    events.push(...parser.push(chunk));
  }
  events.push(...parser.end());
  return events;
}

function eventsMatch(a: readonly SseEvent[], b: readonly SseEvent[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((event, index) => {
    const other = b[index];
    return other !== undefined && sseEventsEqual(event, other);
  });
}

test('serialize → parse round-trips any event with an id, event name, and data lines', () => {
  fc.assert(
    fc.property(
      safeText,
      safeText,
      fc.array(safeText, {maxLength: 4}),
      (id, name, data) => {
        const wire =
          `id: ${id}\n` +
          `event: ${name}\n` +
          data.map(d => `data: ${d}\n`).join('') +
          '\n';
        const events = parseChunks([encoder.encode(wire)]);
        const event = events[0];
        if (events.length !== 1 || event === undefined) return false;
        return (
          event.id === id &&
          event.event === name &&
          JSON.stringify(event.data) === JSON.stringify(data)
        );
      },
    ),
  );
});

test('arbitrary SSE streams produce identical events across randomized chunk splits and empty chunks (#126, #148)', () => {
  const streamArb = fc.record({
    leadingBom: fc.boolean(),
    lines: fc.array(fc.tuple(fieldLineArb, eolArb), {
      minLength: 1,
      maxLength: 16,
    }),
    trailingLine: fc.option(fieldLineArb, {nil: undefined}),
  });

  fc.assert(
    fc.property(
      streamArb,
      fc.array(fc.integer({min: 0, max: 512}), {maxLength: 20}),
      fc.array(fc.boolean(), {minLength: 24, maxLength: 24}),
      (spec, rawPoints, injectEmpty) => {
        const body =
          (spec.leadingBom ? '\uFEFF' : '') +
          spec.lines.map(([line, eol]) => `${line}${eol}`).join('') +
          (spec.trailingLine ?? '');
        const all = encoder.encode(body);
        const baseline = parseChunks([all]);

        const cuts = [
          ...new Set(
            rawPoints
              .map(p => (all.length > 1 ? (p % (all.length - 1)) + 1 : 0))
              .filter(p => p > 0 && p < all.length),
          ),
        ].sort((a, b) => a - b);

        const chunks: Uint8Array[] = [];
        let prev = 0;
        let idx = 0;
        for (const cut of cuts) {
          if (injectEmpty[idx % injectEmpty.length]) {
            chunks.push(new Uint8Array(0));
          }
          chunks.push(all.slice(prev, cut));
          prev = cut;
          idx += 1;
        }
        chunks.push(all.slice(prev));
        if (injectEmpty[idx % injectEmpty.length]) {
          chunks.push(new Uint8Array(0));
        }

        return eventsMatch(parseChunks(chunks), baseline);
      },
    ),
    {numRuns: 300},
  );
});
