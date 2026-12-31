// SPDX-License-Identifier: MIT
// packages/body-file/src/file-body.test.ts
// Exercises: HTTP-40/BODY-11 (fail-fast construction validation, fresh handle per write, replayable),
// BODY-13 (short-write detection), BODY-12/TRANSPORT-28 (recognizable by type)
/* eslint-disable max-lines-per-function -- file body tests need full I/O lifecycle setup */
import {afterEach, beforeEach, describe, expect, test} from 'bun:test';
import {mkdtemp, rm, truncate, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileBody} from './file-body.js';

let dir: string;
let filePath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'body-file-'));
  filePath = join(dir, 'payload.bin');
  await writeFile(filePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
});

afterEach(async () => {
  await rm(dir, {recursive: true, force: true});
});

describe('fileBody (HTTP-40, BODY-11)', () => {
  test('is recognizable by kind and replayable', () => {
    const body = fileBody(filePath);
    expect(body.kind).toBe('file');
    expect(body.replayable).toBe(true);
    expect(body.contentLength).toBe(8);
    expect(body.mediaType).toBeUndefined();
  });

  test('rejects a nonexistent path at construction', () => {
    expect(() => fileBody(join(dir, 'missing.bin'))).toThrow();
  });

  test('rejects a directory path at construction', () => {
    expect(() => fileBody(dir)).toThrow();
  });

  test('rejects a negative start or out-of-range count at construction', () => {
    expect(() => fileBody(filePath, {start: -1})).toThrow();
    expect(() => fileBody(filePath, {start: 4, count: 10})).toThrow();
    expect(() => fileBody(filePath, {count: -1})).toThrow();
    expect(() => fileBody(filePath, {start: 100})).toThrow();
  });

  test('writeTo closes the sink on success and releases its lock (BODY-1)', async () => {
    const body = fileBody(filePath);
    let closes = 0;
    let aborts = 0;
    let completed = false;
    const sink = new WritableStream<Uint8Array>({
      write() {
        // no-op: we only care about sink lifecycle tracking
      },
      close() {
        closes += 1;
        completed = true;
      },
      abort() {
        aborts += 1;
      },
    });
    await body.writeTo(sink);
    expect(closes).toBe(1);
    expect(aborts).toBe(0);
    expect(completed).toBe(true);
    expect(sink.locked).toBe(false);
  });

  test('writeTo streams exactly the declared byte range and closes the sink', async () => {
    const body = fileBody(filePath, {start: 2, count: 4});
    const chunks: Uint8Array[] = [];
    let closes = 0;
    const sink = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
      },
      close() {
        closes += 1;
      },
    });
    await body.writeTo(sink);
    const totalLength = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const written = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      written.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(written).toEqual(new Uint8Array([3, 4, 5, 6]));
    expect(closes).toBe(1);
    expect(sink.locked).toBe(false);
  });

  test('writeTo handles 0 count and closes the sink', async () => {
    const body = fileBody(filePath, {start: 0, count: 0});
    const chunks: Uint8Array[] = [];
    let closes = 0;
    let aborts = 0;
    const sink = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
      },
      close() {
        closes += 1;
      },
      abort() {
        aborts += 1;
      },
    });
    await body.writeTo(sink);
    expect(chunks.length).toBe(0);
    expect(closes).toBe(1);
    expect(aborts).toBe(0);
    expect(sink.locked).toBe(false);
  });

  test('writeTo handles an empty 0-byte file and closes the sink', async () => {
    const emptyPath = join(dir, 'empty.bin');
    await writeFile(emptyPath, new Uint8Array(0));
    const body = fileBody(emptyPath);
    let closes = 0;
    let aborts = 0;
    const sink = new WritableStream<Uint8Array>({
      close() {
        closes += 1;
      },
      abort() {
        aborts += 1;
      },
    });
    await body.writeTo(sink);
    expect(body.contentLength).toBe(0);
    expect(closes).toBe(1);
    expect(aborts).toBe(0);
    expect(sink.locked).toBe(false);
  });

  test('writeTo opens a fresh handle on each call and closes each sink (replayable)', async () => {
    const body = fileBody(filePath);
    const first: number[] = [];
    const second: number[] = [];
    let firstClosed = 0;
    let secondClosed = 0;
    await body.writeTo(
      new WritableStream({
        write(c) {
          first.push(...c);
        },
        close() {
          firstClosed += 1;
        },
      }),
    );
    await body.writeTo(
      new WritableStream({
        write(c) {
          second.push(...c);
        },
        close() {
          secondClosed += 1;
        },
      }),
    );
    expect(second).toEqual(first);
    expect(firstClosed).toBe(1);
    expect(secondClosed).toBe(1);
  });
});

describe('fileBody writeTo failure paths (BODY-13, RECOV-12)', () => {
  test('aborts the sink and never closes it when the file is truncated after construction', async () => {
    const body = fileBody(filePath);
    await truncate(filePath, 3);
    let closes = 0;
    let aborts = 0;
    let abortReason: unknown;
    const sink = new WritableStream<Uint8Array>({
      write() {
        // accept prefix bytes before EOF reveals truncation
      },
      close() {
        closes += 1;
      },
      abort(reason) {
        aborts += 1;
        abortReason = reason;
      },
    });

    let caught: unknown;
    try {
      await body.writeTo(sink);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('transferred 3 of 8 bytes');
    expect(aborts).toBe(1);
    expect(abortReason).toBe(caught);
    expect(closes).toBe(0);
    expect(sink.locked).toBe(false);
  });

  test('aborts the sink and never closes it when the file is deleted after construction', async () => {
    const body = fileBody(filePath);
    await unlink(filePath);
    let closes = 0;
    let aborts = 0;
    let abortReason: unknown;
    const sink = new WritableStream<Uint8Array>({
      close() {
        closes += 1;
      },
      abort(reason) {
        aborts += 1;
        abortReason = reason;
      },
    });

    let caught: unknown;
    try {
      await body.writeTo(sink);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(aborts).toBe(1);
    expect(abortReason).toBe(caught);
    expect(closes).toBe(0);
    expect(sink.locked).toBe(false);
  });

  test('does not let a throwing sink.abort() displace the primary read failure (RECOV-12)', async () => {
    const body = fileBody(filePath);
    await truncate(filePath, 2);
    let aborts = 0;
    const sink = new WritableStream<Uint8Array>({
      write() {
        // accept prefix bytes before EOF reveals truncation
      },
      abort() {
        aborts += 1;
        throw new Error('abort failed');
      },
    });

    await expect(body.writeTo(sink)).rejects.toThrow(
      'short write: transferred 2 of 8 bytes',
    );
    expect(aborts).toBe(1);
    expect(sink.locked).toBe(false);
  });

  test('propagates a sink.write() failure without closing the sink', async () => {
    const body = fileBody(filePath);
    let closes = 0;
    const sink = new WritableStream<Uint8Array>({
      write: () => {
        throw new Error('sink write error');
      },
      close() {
        closes += 1;
      },
    });
    await expect(body.writeTo(sink)).rejects.toThrow('sink write error');
    expect(closes).toBe(0);
    expect(sink.locked).toBe(false);
  });

  test('propagates a sink.close() failure unwrapped without calling abort()', async () => {
    const body = fileBody(filePath);
    let closes = 0;
    let aborts = 0;
    const sink = new WritableStream<Uint8Array>({
      write() {
        // accept bytes cleanly
      },
      close() {
        closes += 1;
        throw new Error('sink close error');
      },
      abort() {
        aborts += 1;
      },
    });
    await expect(body.writeTo(sink)).rejects.toThrow('sink close error');
    expect(closes).toBe(1);
    expect(aborts).toBe(0);
    expect(sink.locked).toBe(false);
  });
});
