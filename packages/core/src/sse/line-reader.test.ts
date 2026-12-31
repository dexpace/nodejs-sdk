// SPDX-License-Identifier: MIT
// packages/core/src/sse/line-reader.test.ts
// Exercises: SSE-2 (LF, CR, CRLF; CRLF is one terminator; a lone CR terminates by itself), SSE-12 (one leading
// BOM consumed via lookahead, a later BOM preserved as data), SSE-14 (a final unterminated line is content),
// SSE-19 (optional line cap, off by default), #126 (synchronous chunk splitting), #148 (empty chunks skipped).
import {expect, test} from 'bun:test';
import {SSE_END, SseLineReader, SseLineTooLongError} from './line-reader.js';

const encoder = new TextEncoder();

function toBytes(chunk: string | Uint8Array): Uint8Array {
  return typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
}

function drain(
  chunks: readonly (string | Uint8Array)[],
  maxLineBytes?: number,
): string[] {
  const reader = new SseLineReader(maxLineBytes);
  const lines: string[] = [];
  for (const chunk of chunks) {
    lines.push(...reader.push(toBytes(chunk)));
  }
  lines.push(...reader.end());
  return lines;
}

test('LF terminates a line (SSE-2)', () => {
  expect(drain(['a\nb\n'])).toEqual(['a', 'b']);
});

test('CRLF is a single terminator, not two (SSE-2)', () => {
  expect(drain(['a\r\nb\r\n'])).toEqual(['a', 'b']);
});

test('a lone CR terminates a line by itself (SSE-2)', () => {
  expect(drain(['a\rb\r'])).toEqual(['a', 'b']);
});

test('mixed terminators in one stream all work', () => {
  expect(drain(['a\nb\r\nc\rd\n'])).toEqual(['a', 'b', 'c', 'd']);
});

test('a CR ending one chunk and an LF starting the next is ONE terminator', () => {
  // The framing bug this reader exists to avoid: a naive splitter emits a spurious empty line here, which in
  // SSE means a spurious event dispatch.
  expect(drain(['a\r', '\nb\n'])).toEqual(['a', 'b']);
});

test('a CR at the very end of the stream still terminates its line', () => {
  expect(drain(['a\r'])).toEqual(['a']);
});

test('a final line with no terminator is returned as content (SSE-14)', () => {
  expect(drain(['a\nb'])).toEqual(['a', 'b']);
});

test('an empty stream yields no lines', () => {
  expect(drain([])).toEqual([]);
});

test('blank lines are preserved — they are the dispatch boundary', () => {
  expect(drain(['a\n\nb\n'])).toEqual(['a', '', 'b']);
});

test('one leading BOM is consumed exactly once (SSE-12)', () => {
  expect(drain(['\uFEFFdata: x\n'])).toEqual(['data: x']);
});

test('a leading BOM split byte-by-byte across chunks is consumed (SSE-12)', () => {
  expect(
    drain([
      Uint8Array.of(0xef),
      Uint8Array.of(0xbb),
      Uint8Array.of(0xbf),
      'data: x\n',
    ]),
  ).toEqual(['data: x']);
  expect(drain([Uint8Array.of(0xef, 0xbb, 0xbf)])).toEqual([]);
  expect(drain([Uint8Array.of(0xef, 0xbb, 0xbf, 0x0d), '\n'])).toEqual(['']);
});

test('a partial or non-BOM 0xEF prefix is preserved intact (SSE-12)', () => {
  expect(drain([Uint8Array.of(0xef), 'a\n'])).toEqual(['\uFFFDa']);
  // 0xEF 0xBB is a maximal subpart of a truncated 3-byte UTF-8 sequence → single U+FFFD.
  expect(drain([Uint8Array.of(0xef, 0xbb), '\n'])).toEqual(['\uFFFD']);
  expect(drain([Uint8Array.of(0xef)])).toEqual(['\uFFFD']);
  expect(drain([Uint8Array.of(0xef, 0xbb)])).toEqual(['\uFFFD']);
  // Valid 3-byte UTF-8 characters sharing the 0xEF or 0xEF 0xBB prefix survive split across chunks.
  expect(drain([Uint8Array.of(0xef), Uint8Array.of(0xbc, 0xa1), '\n'])).toEqual(
    ['\uFF21'],
  );
  expect(
    drain([
      Uint8Array.of(0xef),
      Uint8Array.of(0xbb),
      Uint8Array.of(0x80),
      '\n',
    ]),
  ).toEqual(['\uFEC0']);
});

test('a non-BOM prefix survives the lookahead intact (SSE-12)', () => {
  expect(drain(['data: x\n'])).toEqual(['data: x']);
});

test('a BOM later in the stream is preserved as ordinary data (SSE-12)', () => {
  expect(drain(['data: a\uFEFFb\n'])).toEqual(['data: a\uFEFFb']);
});

test('a multi-byte character split across chunks decodes correctly', () => {
  const bytes = encoder.encode('data: ü\n');
  const split = bytes.indexOf(0xc3);
  expect(drain([bytes.slice(0, split + 1), bytes.slice(split + 1)])).toEqual([
    'data: ü',
  ]);
});

test('no line cap applies by default (SSE-19)', () => {
  const long = 'x'.repeat(100_000);
  expect(drain([`${long}\n`])).toEqual([long]);
});

test('an explicit cap rejects an oversized line (SSE-19)', () => {
  const reader = new SseLineReader(10);
  expect(() => reader.push(encoder.encode('x'.repeat(50)))).toThrow(
    SseLineTooLongError,
  );
});

test('exact maxLineBytes boundary passes while limit + 1 fails, across chunks and BOM (SSE-19)', () => {
  expect(drain(['abcde\n'], 5)).toEqual(['abcde']);
  expect(drain(['abc', 'de', '\n'], 5)).toEqual(['abcde']);
  expect(drain(['abc', 'de'], 5)).toEqual(['abcde']);
  // Leading BOM bytes are stripped before line content length is measured.
  expect(drain(['\uFEFFa\n'], 1)).toEqual(['a']);

  // Oversized across chunk boundary.
  const across = new SseLineReader(5);
  expect(across.push(encoder.encode('abc'))).toEqual([]);
  expect(across.push(encoder.encode('de'))).toEqual([]);
  expect(() => across.push(encoder.encode('f'))).toThrow(SseLineTooLongError);

  // False BOM prefix counts toward maxLineBytes both mid-chunk and at EOF.
  const falseBomMid = new SseLineReader(1);
  expect(() => falseBomMid.push(Uint8Array.of(0xef, 0xbb, 0x61))).toThrow(
    SseLineTooLongError,
  );

  const falseBomEof = new SseLineReader(1);
  expect(falseBomEof.push(Uint8Array.of(0xef, 0xbb))).toEqual([]);
  expect(() => falseBomEof.end()).toThrow(SseLineTooLongError);
});

test('nextLine() yields valid lines ahead of an oversized line in the same chunk (SSE-19)', () => {
  const reader = new SseLineReader(5);
  reader.feed(encoder.encode('ok\ntoolongline\n'));
  expect(reader.nextLine()).toBe('ok');
  expect(() => reader.nextLine()).toThrow(SseLineTooLongError);
  expect(reader.nextLine()).toBe(SSE_END);
});

test('the end sentinel is stable — repeated pulls past EOF keep reporting the end', () => {
  // Not a duplicate of the parser's SSE-15 test. The parser has its own `#ended` guard that would mask a reader
  // which kept answering; this asserts the reader itself terminates, because a reader that returns `''` forever
  // is an infinite supply of SSE dispatch boundaries.
  const reader = new SseLineReader();
  reader.feed(encoder.encode('a\n'));
  expect(reader.nextLine()).toBe('a');
  expect(reader.nextLine()).toBeUndefined();
  reader.finish();
  expect(reader.nextLine()).toBe(SSE_END);
  expect(reader.nextLine()).toBe(SSE_END);
  expect(reader.nextLine()).toBe(SSE_END);
  expect(reader.end()).toEqual([]);
});

test('a CRLF-terminated stream emits no trailing empty line', () => {
  // The LF of a final `\r\n` is swallowed as the second half of one terminator, leaving nothing buffered. If
  // EOF-with-an-empty-buffer were treated as content rather than as the end, this would yield a phantom `''` —
  // and a phantom `''` is a phantom event dispatch.
  expect(drain(['a\r\n'])).toEqual(['a']);
  expect(drain(['a\r\nb\r\n'])).toEqual(['a', 'b']);
});

test('a BOM on subsequent lines is preserved as line content (SSE-12)', () => {
  expect(drain(['data: x\n\uFEFFdata: y\n'])).toEqual([
    'data: x',
    '\uFEFFdata: y',
  ]);
  expect(drain(['\uFEFF\uFEFFdata: x\n'])).toEqual(['\uFEFFdata: x']);
});

test('oversized line error permanently marks the reader ended (SSE-19)', () => {
  const reader = new SseLineReader(5);
  let caught: unknown;
  try {
    reader.push(encoder.encode('toolongline\n'));
  } catch (e: unknown) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(SseLineTooLongError);
  expect(reader.nextLine()).toBe(SSE_END);
  // Feeding additional bytes after a terminal error is a no-op.
  expect(reader.push(encoder.encode('ok\n'))).toEqual([]);
});

test('empty Uint8Array chunks are silently skipped anywhere in the stream (#148)', () => {
  const empty = new Uint8Array(0);
  expect(drain([empty, empty])).toEqual([]);
  expect(
    drain([
      empty,
      Uint8Array.of(0xef),
      empty,
      Uint8Array.of(0xbb, 0xbf),
      empty,
      'data: a\r',
      empty,
      empty,
      '\ndata: ',
      Uint8Array.of(0xc3),
      empty,
      Uint8Array.of(0xbc),
      '\n',
      empty,
    ]),
  ).toEqual(['data: a', 'data: ü']);
});

test('reusing or mutating a caller buffer after push() does not corrupt carried bytes', () => {
  const reader = new SseLineReader();
  const reusable = new Uint8Array(4);
  reusable.set(encoder.encode('hel'));
  expect(reader.push(reusable.subarray(0, 3))).toEqual([]);
  // Overwrite the same backing buffer before pushing the rest of the line.
  reusable.set(encoder.encode('lo\n!'));
  expect(reader.push(reusable.subarray(0, 3))).toEqual(['hello']);
  expect(reader.end()).toEqual([]);
});

test('invalid maxLineBytes fails loudly at construction', () => {
  expect(() => new SseLineReader(0)).toThrow();
  expect(() => new SseLineReader(-5)).toThrow();
  expect(() => new SseLineReader(1.5)).toThrow();
});
