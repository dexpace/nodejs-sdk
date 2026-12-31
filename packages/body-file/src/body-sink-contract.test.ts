// SPDX-License-Identifier: MIT
// packages/body-file/src/body-sink-contract.test.ts
// Exercises: HTTP-36/BODY-1 (every Body.writeTo closes its sink on success and aborts it on
// failure), BODY-2 (multipartBody), HTTP-38/BODY-35 (formUrlEncodedBody), BODY-9/BODY-10
// (streamBody unknown-length and declared-length), HTTP-40/BODY-11/BODY-13 (fileBody), SERDE-2
// (serdeBody), RECOV-12 (sink write/close failure semantics).
/* eslint-disable max-lines-per-function -- shared matrix covers every body factory in one suite */
import {afterEach, beforeEach, describe, expect, test} from 'bun:test';
import {mkdtemp, rm, truncate, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  byteArrayBody,
  formUrlEncodedBody,
  multipartBody,
  serdeBody,
  streamBody,
  stringBody,
  type Body,
  type Serde,
} from '@dexpace/core';
import {fileBody} from './file-body.js';

interface SinkRecord {
  bytes: number;
  closes: number;
  aborts: number;
  abortReason: unknown;
}

function trackingSink(overrides: UnderlyingSink<Uint8Array> = {}): {
  readonly sink: WritableStream<Uint8Array>;
  readonly record: SinkRecord;
} {
  const record: SinkRecord = {
    bytes: 0,
    closes: 0,
    aborts: 0,
    abortReason: undefined,
  };
  const sink = new WritableStream<Uint8Array>({
    write(chunk, controller) {
      record.bytes += chunk.byteLength;
      return overrides.write?.(chunk, controller);
    },
    close() {
      record.closes += 1;
      return overrides.close?.();
    },
    abort(reason) {
      record.aborts += 1;
      record.abortReason = reason;
      return overrides.abort?.(reason);
    },
  });
  return {sink, record};
}

function readableOf(
  ...chunks: readonly (readonly number[])[]
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
      controller.close();
    },
  });
}

function erroringReadable(error: Error): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from([1]));
      controller.error(error);
    },
  });
}

const stubSerde: Serde = {
  mediaType: 'application/json',
  serializer: {
    serializeToString: value => JSON.stringify(value),
    serialize: value => new TextEncoder().encode(JSON.stringify(value)),
    serializeInto: () => 0,
    serializeTo: () => Promise.resolve(),
  },
  deserializer: {
    deserialize: () => {
      throw new Error('unused');
    },
    deserializeFrom: () => Promise.reject(new Error('unused')),
  },
};

const emptySerde: Serde = {
  ...stubSerde,
  serializer: {
    ...stubSerde.serializer,
    serialize: () => new Uint8Array(0),
  },
};

async function expectRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected writeTo() to reject, but it resolved');
}

describe('Body.writeTo shared sink-ownership contract (every body factory)', () => {
  let dir: string;
  let filePath: string;
  let emptyFilePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'body-contract-'));
    filePath = join(dir, 'payload.bin');
    emptyFilePath = join(dir, 'empty.bin');
    await writeFile(filePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    await writeFile(emptyFilePath, new Uint8Array(0));
  });

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  function allSuccessFactories(): readonly {
    readonly name: string;
    readonly create: () => Body;
  }[] {
    return [
      {
        name: 'byteArrayBody (non-empty)',
        create: () => byteArrayBody(Uint8Array.from([1, 2, 3])),
      },
      {
        name: 'byteArrayBody (empty)',
        create: () => byteArrayBody(new Uint8Array(0)),
      },
      {name: 'stringBody (non-empty)', create: () => stringBody('hello')},
      {name: 'stringBody (empty)', create: () => stringBody('')},
      {
        name: 'formUrlEncodedBody (non-empty)',
        create: () => formUrlEncodedBody({a: 'b'}),
      },
      {
        name: 'formUrlEncodedBody (empty)',
        create: () => formUrlEncodedBody({}),
      },
      {
        name: 'serdeBody (non-empty)',
        create: () => serdeBody({ok: true}, stubSerde),
      },
      {
        name: 'serdeBody (empty)',
        create: () => serdeBody(null, emptySerde),
      },
      {
        name: 'streamBody (unknown length, non-empty)',
        create: () => streamBody(readableOf([1, 2, 3])),
      },
      {
        name: 'streamBody (unknown length, empty)',
        create: () => streamBody(readableOf()),
      },
      {
        name: 'streamBody (declared length, non-empty)',
        create: () => streamBody(readableOf([1, 2], [3]), undefined, 3),
      },
      {
        name: 'streamBody (declared length 0)',
        create: () => streamBody(readableOf(), undefined, 0),
      },
      {
        name: 'multipartBody (non-empty)',
        create: () => multipartBody([{name: 'a', body: stringBody('x')}], 'B'),
      },
      {
        name: 'multipartBody (empty parts)',
        create: () => multipartBody([], 'B'),
      },
      {
        name: 'multipartBody (with fileBody part)',
        create: () =>
          multipartBody([{name: 'f', body: fileBody(filePath)}], 'B'),
      },
      {name: 'fileBody (full)', create: () => fileBody(filePath)},
      {
        name: 'fileBody (range)',
        create: () => fileBody(filePath, {start: 2, count: 4}),
      },
      {
        name: 'fileBody (count: 0)',
        create: () => fileBody(filePath, {start: 0, count: 0}),
      },
      {name: 'fileBody (empty file)', create: () => fileBody(emptyFilePath)},
    ];
  }

  test('every body factory closes the sink once and never aborts on success', async () => {
    for (const {name, create} of allSuccessFactories()) {
      const body = create();
      const {sink, record} = trackingSink();
      await body.writeTo(sink);
      expect({name, closes: record.closes, aborts: record.aborts}).toEqual({
        name,
        closes: 1,
        aborts: 0,
      });
      if (body.contentLength >= 0) {
        expect({name, bytes: record.bytes}).toEqual({
          name,
          bytes: body.contentLength,
        });
      }
    }
  });

  test('every producer-failing body factory aborts the sink once and never closes it', async () => {
    const truncatedPath = join(dir, 'truncated.bin');
    await writeFile(truncatedPath, new Uint8Array([1, 2, 3, 4, 5, 6]));
    const truncatedBody = fileBody(truncatedPath);
    await truncate(truncatedPath, 2);

    const deletedPath = join(dir, 'deleted.bin');
    await writeFile(deletedPath, new Uint8Array([1, 2, 3, 4]));
    const deletedBody = fileBody(deletedPath);
    await unlink(deletedPath);

    const failingCases: readonly {
      readonly name: string;
      readonly body: Body;
    }[] = [
      {
        name: 'streamBody (unknown length, source error)',
        body: streamBody(erroringReadable(new Error('stream broke'))),
      },
      {
        name: 'streamBody (declared length, short stream)',
        body: streamBody(readableOf([1]), undefined, 5),
      },
      {
        name: 'streamBody (declared length, source error)',
        body: streamBody(
          erroringReadable(new Error('exact stream broke')),
          undefined,
          5,
        ),
      },
      {
        name: 'multipartBody (short part)',
        body: multipartBody(
          [{name: 'p', body: streamBody(readableOf([1]), undefined, 5)}],
          'B',
        ),
      },
      {
        name: 'multipartBody (truncated fileBody part)',
        body: multipartBody([{name: 'f', body: truncatedBody}], 'B'),
      },
      {name: 'fileBody (truncated after construction)', body: truncatedBody},
      {name: 'fileBody (deleted after construction)', body: deletedBody},
    ];

    for (const {name, body} of failingCases) {
      const {sink, record} = trackingSink();
      const error = await expectRejection(body.writeTo(sink));
      expect({
        name,
        closes: record.closes,
        aborts: record.aborts,
        reasonMatches: record.abortReason === error,
      }).toEqual({
        name,
        closes: 0,
        aborts: 1,
        reasonMatches: true,
      });
    }
  });

  test('every non-empty body factory surfaces a sink.write() error and never closes', async () => {
    const nonEmptyFactories: readonly {
      readonly name: string;
      readonly create: () => Body;
    }[] = [
      {
        name: 'byteArrayBody',
        create: () => byteArrayBody(Uint8Array.from([1, 2])),
      },
      {name: 'stringBody', create: () => stringBody('hi')},
      {name: 'formUrlEncodedBody', create: () => formUrlEncodedBody({a: 'b'})},
      {name: 'serdeBody', create: () => serdeBody({a: 1}, stubSerde)},
      {
        name: 'streamBody (unknown)',
        create: () => streamBody(readableOf([1, 2])),
      },
      {
        name: 'streamBody (exact)',
        create: () => streamBody(readableOf([1, 2]), undefined, 2),
      },
      {
        name: 'multipartBody',
        create: () => multipartBody([{name: 'a', body: stringBody('x')}], 'B'),
      },
      {name: 'fileBody', create: () => fileBody(filePath)},
    ];

    for (const {name, create} of nonEmptyFactories) {
      const sinkError = new Error(`sink write failed for ${name}`);
      const {sink, record} = trackingSink({
        write: () => {
          throw sinkError;
        },
      });
      const caught = await expectRejection(create().writeTo(sink));
      expect({
        name,
        sameError: caught === sinkError,
        closes: record.closes,
      }).toEqual({
        name,
        sameError: true,
        closes: 0,
      });
    }
  });

  test('every body factory propagates a sink.close() error without calling abort()', async () => {
    for (const {name, create} of allSuccessFactories()) {
      const closeError = new Error(`sink close failed for ${name}`);
      const {sink, record} = trackingSink({
        close: () => {
          throw closeError;
        },
      });
      const caught = await expectRejection(create().writeTo(sink));
      expect({
        name,
        sameError: caught === closeError,
        closes: record.closes,
        aborts: record.aborts,
      }).toEqual({
        name,
        sameError: true,
        closes: 1,
        aborts: 0,
      });
    }
  });
});
