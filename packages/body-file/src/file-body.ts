// SPDX-License-Identifier: MIT
// packages/body-file/src/file-body.ts
import {createReadStream, statSync} from 'node:fs';
import type {FileBodyDescriptor} from '@dexpace/core';
import {invariant} from './invariant.js';

/**
 * Options for configuring a file-backed request body.
 *
 * @public
 */
export interface FileBodyOptions {
  /** The starting byte offset within the file (default 0). */
  readonly start?: number;
  /** The number of bytes to stream (default: remaining bytes from start to end of file). */
  readonly count?: number;
}

interface FileSlice {
  readonly path: string;
  readonly start: number;
  readonly count: number;
}

/**
 * Runs `write` against a fresh writer over `sink`, closing it on success and aborting it on
 * failure while releasing the lock on every exit path (Body.writeTo contract, RECOV-12).
 */
async function withSinkWriter(
  sink: WritableStream<Uint8Array>,
  write: (writer: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>,
): Promise<void> {
  const writer = sink.getWriter();
  try {
    try {
      await write(writer);
    } catch (error: unknown) {
      // Best-effort: abort() rejects on an already-errored stream, and a sink whose own abort()
      // throws must not displace the primary failure (RECOV-12).
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
    // On the success path a close failure IS the primary failure, so it propagates unwrapped.
    await writer.close();
  } finally {
    writer.releaseLock();
  }
}

async function streamFileSlice(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  slice: FileSlice,
): Promise<void> {
  if (slice.count === 0) return;
  let transferred = 0;
  const stream = createReadStream(slice.path, {
    start: slice.start,
    end: slice.start + slice.count - 1,
  });
  try {
    for await (const chunk of stream) {
      const bytes = chunk as Buffer;
      await writer.write(
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      );
      transferred += bytes.byteLength;
    }
    invariant(
      transferred === slice.count,
      `short write: transferred ${String(transferred)} of ${String(slice.count)} bytes`,
    );
  } finally {
    stream.destroy();
  }
}

/**
 * Creates a file-backed request body descriptor with fail-fast construction validation (HTTP-40, BODY-11).
 *
 * @param path - the absolute or relative path to the regular file.
 * @param options - optional byte range (start offset and count).
 * @returns an immutable `FileBodyDescriptor`.
 * @throws Error if the file does not exist, is not a regular file, or if the byte range is invalid.
 *
 * @public
 */
export function fileBody(
  path: string,
  options: FileBodyOptions = {},
): FileBodyDescriptor {
  const stats = statSync(path);
  invariant(stats.isFile(), `not a regular file: ${path}`);
  const start = options.start ?? 0;
  invariant(start >= 0, `start must be non-negative, got ${String(start)}`);
  invariant(
    start <= stats.size,
    `start (${String(start)}) exceeds file size (${String(stats.size)})`,
  );
  const count = options.count ?? stats.size - start;
  invariant(count >= 0, `count must be non-negative, got ${String(count)}`);
  invariant(
    start + count <= stats.size,
    `start + count (${String(start + count)}) exceeds file size (${String(stats.size)})`,
  );

  return Object.freeze({
    kind: 'file' as const,
    mediaType: undefined,
    contentLength: count,
    replayable: true,
    path,
    start,
    count,
    async writeTo(sink: WritableStream<Uint8Array>): Promise<void> {
      await withSinkWriter(sink, writer =>
        streamFileSlice(writer, {path, start, count}),
      );
    },
  });
}
