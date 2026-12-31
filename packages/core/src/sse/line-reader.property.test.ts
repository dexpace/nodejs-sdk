// SPDX-License-Identifier: MIT
// packages/core/src/sse/line-reader.property.test.ts
// The guarantee the carry buffer exists to provide: how bytes arrive (including empty chunks) must not change
// how lines come out.
import {test} from 'bun:test';
import fc from 'fast-check';
import {SseLineReader} from './line-reader.js';

const FIXTURE =
  '\uFEFFdata: a\r\ndata: ü😀日本語\rdata: \uFEFFc\n\nid: 7\ndata: tail';

function linesFromChunks(chunks: readonly Uint8Array[]): string[] {
  const reader = new SseLineReader();
  const lines: string[] = [];
  for (const chunk of chunks) {
    lines.push(...reader.push(chunk));
  }
  lines.push(...reader.end());
  return lines;
}

test('the line sequence is identical for every chunk split of the same bytes, with or without empty chunks', () => {
  const all = new TextEncoder().encode(FIXTURE);
  const expected = linesFromChunks([all]);

  fc.assert(
    fc.property(
      fc.uniqueArray(fc.integer({min: 1, max: all.length - 1}), {
        maxLength: 10,
      }),
      fc.array(fc.boolean(), {minLength: 12, maxLength: 12}),
      (rawCuts, injectEmpty) => {
        const cuts = [...rawCuts].sort((a, b) => a - b);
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
        const actual = linesFromChunks(chunks);
        return JSON.stringify(actual) === JSON.stringify(expected);
      },
    ),
    {numRuns: 300},
  );
});
