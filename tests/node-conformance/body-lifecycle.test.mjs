// SPDX-License-Identifier: MIT
// tests/node-conformance/body-lifecycle.test.mjs
//
// Phase 3b's public body surface, driven through the `@dexpace/core` specifier — the path a real consumer
// takes — on Node's Web Streams rather than Bun's.
//
// The reader-lock cases are the reason this file exists. `ReadableStream.cancel()` rejects with a
// TypeError on a locked stream, that check runs BEFORE the state check, and reading to `{done: true}`
// does NOT release the lock. Every one of those is spec text that two independent implementations can
// get subtly different, and getting it wrong turns every successful read into a rejection or silently
// holds a connection open.
import assert from 'node:assert/strict';
import {mkdtemp, rm, truncate, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, it} from 'node:test';
import {fileBody} from '@dexpace/body-file';
import {
  byteArrayBody,
  formUrlEncodedBody,
  Headers,
  materialize,
  multipartBody,
  Protocol,
  Request,
  Response,
  serdeBody,
  Status,
  streamBody,
  stringBody,
  toHttpError,
} from '@dexpace/core';
// The two logging taps are `@internal` -- `body/index.ts` holds them and the public barrel deliberately
// does not, so they are reached by direct `dist/` file path, exactly as `io-byte-stream.test.mjs` reaches
// `io/`. Still the BUILT artifact, never `src/`.
import {withRequestLogging} from '../../packages/core/dist/body/request-body-logging.js';
import {withResponseLogging} from '../../packages/core/dist/body/response-body-logging.js';

/** `Response` above is the SDK's model class, which shadows the platform global this file also needs. */
const PlatformResponse = globalThis.Response;

function streamOf(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.from(bytes));
      controller.close();
    },
  });
}

function responseWith(code, body, headers = Headers.newBuilder().build()) {
  return Response.newBuilder()
    .request(Request.newBuilder().url('https://example.com').build())
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(code))
    .headers(headers)
    .body(body)
    .build();
}

async function collect(body) {
  const chunks = [];
  await body.writeTo(
    new WritableStream({
      write: chunk => void chunks.push(Uint8Array.from(chunk)),
    }),
  );
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

describe('Response reader-lock discipline on Node', () => {
  it('bytes() succeeds and closes, rather than being replaced by a cancel-on-locked TypeError', async () => {
    const response = responseWith(
      200,
      streamOf([...new TextEncoder().encode('hello')]),
    );
    assert.equal(new TextDecoder().decode(await response.bytes()), 'hello');
    // Idempotent, and already closed by bytes()' own finally.
    await response.close();
  });

  it('text() decodes with the declared charset and closes', async () => {
    const headers = Headers.newBuilder()
      .add('content-type', 'text/plain;charset=iso-8859-1')
      .build();
    const response = responseWith(200, streamOf([0x68, 0xe9]), headers);
    assert.equal(await response.text(), 'hé');
  });

  it('close() releases the connection even when the body was never read', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    await responseWith(204, stream).close();
    assert.equal(cancelled, true);
  });

  it('close() tolerates a body an external consumer already locked', async () => {
    const stream = streamOf([1, 2, 3]);
    const response = responseWith(200, stream);
    stream.getReader(); // an external consumer takes the lock; BODY-15 forbids assuming otherwise
    // cancel() on a locked stream rejects with TypeError; close() must swallow exactly that one.
    await response.close();
  });

  it('cancels the body at most once however often close is called', async () => {
    let cancels = 0;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([1]));
      },
    });
    const delegate = stream.cancel.bind(stream);
    stream.cancel = async reason => {
      cancels += 1;
      return delegate(reason);
    };
    const response = responseWith(200, stream);
    await response.close();
    await response.close();
    await response.close();
    assert.equal(cancels, 1);
  });
});

describe('Body.writeTo over Node Web Streams', () => {
  it('writes a byte-array body repeatably, byte-for-byte', async () => {
    const body = byteArrayBody(Uint8Array.from([9, 8, 7]));
    assert.deepEqual([...(await collect(body))], [9, 8, 7]);
    assert.deepEqual([...(await collect(body))], [9, 8, 7]);
  });

  it('does not cancel the caller stream when the sink fails', async () => {
    // pipeTo's default preventCancel:false would cancel the SOURCE here. Whether a runtime honours
    // preventCancel is exactly the kind of Streams-spec detail worth pinning on Node.
    let cancelReason = 'NOT-CANCELLED';
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([1, 2, 3]));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const failing = new WritableStream({
      write() {
        throw new Error('SOCKET GONE');
      },
    });

    await assert.rejects(streamBody(source).writeTo(failing), /SOCKET GONE/);
    assert.equal(cancelReason, 'NOT-CANCELLED');
  });

  it('raises when a declared contentLength disagrees with the stream', async () => {
    const body = streamBody(streamOf([1, 2]), undefined, 5);
    await assert.rejects(
      body.writeTo(new WritableStream({write: () => undefined})),
      error => error.name === 'EndOfStreamError',
    );
  });

  it('refuses a second write of a single-use body', async () => {
    const body = streamBody(streamOf([1]));
    await body.writeTo(new WritableStream({write: () => undefined}));
    await assert.rejects(
      body.writeTo(new WritableStream({write: () => undefined})),
      error => error.name === 'ConsumedBodyError',
    );
  });

  it('materializes a single-use stream body into a replayable one', async () => {
    const replayed = await materialize(streamBody(streamOf([4, 5, 6])));
    assert.equal(replayed.replayable, true);
    assert.deepEqual([...(await collect(replayed))], [4, 5, 6]);
    assert.deepEqual([...(await collect(replayed))], [4, 5, 6]);
  });
});

describe('MultipartBody framing on Node', () => {
  it('generates a boundary from Web Crypto and frames a part', async () => {
    // crypto.getRandomValues is a global on the declared floor; if it were not, every multipart body
    // this SDK produces would throw, and only running here would reveal it.
    const generated = multipartBody([{name: 'a', body: stringBody('x')}]);
    assert.match(
      generated.mediaType,
      /^multipart\/form-data; boundary=dexpace-[A-Za-z0-9]{32}$/,
    );
  });

  it('declares a length equal to the bytes it actually writes', async () => {
    const body = multipartBody(
      [{name: 'field', body: stringBody('value')}],
      'B',
    );
    const written = await collect(body);
    assert.equal(written.length, body.contentLength);
    assert.equal(
      new TextDecoder().decode(written),
      '--B\r\n' +
        'Content-Disposition: form-data; name="field"\r\n' +
        // stringBody declares text/plain; charset=utf-8 by default, so the part carries a Content-Type.
        'Content-Type: text/plain; charset=utf-8\r\n' +
        '\r\n' +
        'value\r\n' +
        '--B--\r\n',
    );
  });
});

describe('toHttpError buffering on Node', () => {
  it('buffers a 4xx body and re-serves it replayably after the connection is released', async () => {
    const payload = [...new TextEncoder().encode('not found')];
    const error = await toHttpError(responseWith(404, streamOf(payload)));
    assert.ok(error);
    assert.equal(error.status, 404);
    assert.equal(error.preview(), 'not found');

    const body = error.body();
    assert.equal(body.replayable, true);
    assert.deepEqual([...(await collect(body))], payload);
    assert.deepEqual([...(await collect(error.body()))], payload);
  });

  it('returns null for a non-error status and leaves the body intact', async () => {
    const response = responseWith(200, streamOf([1, 2, 3]));
    assert.equal(await toHttpError(response), null);
    assert.deepEqual([...(await response.bytes())], [1, 2, 3]);
  });
});

describe("the multipart Content-Type parses in Node's own FormData reader (HTTP-51)", () => {
  // The reproducer for the boundary-quoting fix, and the reason it belongs here rather than only in
  // `bun test`: Bun's `Response.formData()` tolerates an unquoted `boundary=a,b`, Node's (undici's)
  // rejects the whole body with `TypeError: Failed to parse body as FormData`. Two independent parsers
  // disagreeing about a header this SDK generates is precisely what this tree exists to catch.
  for (const boundary of ['a,b', 'bound ary', 'a:b', 'a=b', 'a?b', '(a)/b']) {
    it(`round-trips a body framed with ${JSON.stringify(boundary)}`, async () => {
      const body = multipartBody(
        [{name: 'field', body: stringBody('value')}],
        boundary,
      );
      const parsed = await new PlatformResponse(await collect(body), {
        headers: {'content-type': body.mediaType},
      }).formData();
      assert.equal(parsed.get('field'), 'value');
    });
  }

  it('leaves a boundary that is already a bare token unquoted', () => {
    const body = multipartBody([{name: 'a', body: stringBody('x')}], 'plain-1');
    assert.equal(body.mediaType, 'multipart/form-data; boundary=plain-1');
  });
});

describe('an exact-length copy refuses a zero-length delivery on Node (HTTP-39/BODY-10)', () => {
  it('raises rather than forwarding a chunked-encoding terminator to the sink', async () => {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([1, 2]));
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(Uint8Array.from([3]));
        controller.close();
      },
    });
    const chunkLengths = [];

    await assert.rejects(
      streamBody(source, undefined, 3).writeTo(
        new WritableStream({write: c => void chunkLengths.push(c.length)}),
      ),
      error => error.name === 'SourceContractViolationError',
    );
    assert.deepEqual(chunkLengths, [2]);
  });

  it('still allows a declared length of 0 over a source that just closes', async () => {
    let closed = false;
    await streamBody(
      new ReadableStream({
        start: c => {
          c.close();
        },
      }),
      undefined,
      0,
    ).writeTo(
      new WritableStream({
        write: c => void c,
        close: () => void (closed = true),
      }),
    );
    assert.equal(closed, true);
  });
});

describe('withRequestLogging over Node Web Streams (BODY-17..21)', () => {
  it('mirrors into the tap while the full untruncated payload reaches the primary', async () => {
    const logged = withRequestLogging(
      byteArrayBody(Uint8Array.from([1, 2, 3, 4, 5])),
      2,
    );
    assert.deepEqual([...(await collect(logged))], [1, 2, 3, 4, 5]);
    assert.deepEqual([...logged.snapshot()], [1, 2]);
  });

  it('clears the tap between writes so a retry does not accumulate stale bytes (BODY-18)', async () => {
    const logged = withRequestLogging(
      byteArrayBody(Uint8Array.from([9, 9])),
      8,
    );
    await collect(logged);
    await collect(logged);
    assert.deepEqual([...logged.snapshot()], [9, 9]);
  });

  it('aborts the real sink when the delegate refuses before ever touching the adapter', async () => {
    // A `ConsumedBodyError` on a second write reaches neither handler on the adapter stream, so without
    // the wrapper's own catch the primary writer stays open and locked forever -- a held connection.
    // Whether an abort dispatched on a writer reaches the underlying sink's algorithm, and does so
    // instead of the close algorithm, is runtime plumbing rather than logic.
    const logged = withRequestLogging(
      streamBody(streamOf([1, 2, 3]), undefined, 3),
      8,
    );
    await collect(logged); // consumes the single-use delegate

    let abortReason = 'NOT-ABORTED';
    let closed = false;
    const destination = new WritableStream({
      write: chunk => void chunk,
      close: () => void (closed = true),
      abort: reason => void (abortReason = reason),
    });
    await assert.rejects(
      logged.writeTo(destination),
      error => error.name === 'ConsumedBodyError',
    );
    assert.equal(abortReason.name, 'ConsumedBodyError');
    // Never closed: a broken message must not be committed downstream as a well-formed short one.
    assert.equal(closed, false);
  });
});

describe('withResponseLogging over Node Web Streams (BODY-22..28)', () => {
  function chunked(...chunks) {
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
        controller.close();
      },
    });
  }

  async function readAll(stream) {
    const out = [];
    for await (const chunk of stream) out.push(...chunk);
    return out;
  }

  it('serves the prefix then the still-live tail, one pull at a time (BODY-24)', async () => {
    const logged = withResponseLogging(chunked([1, 2], [3, 4, 5]), 3);
    assert.deepEqual(await readAll(await logged.read()), [1, 2, 3, 4, 5]);
    assert.deepEqual([...logged.snapshot()], [1, 2, 3]);
  });

  it('cancelling the tail stream cancels the delegate exactly once (BODY-27)', async () => {
    let cancels = 0;
    const delegate = chunked([1, 2], [3, 4]);
    const inner = delegate.cancel.bind(delegate);
    delegate.cancel = async reason => {
      cancels += 1;
      return inner(reason);
    };
    const logged = withResponseLogging(delegate, 1);

    await (await logged.read()).cancel();
    await logged.close();
    assert.equal(cancels, 1);
  });

  it('close() leaves the tap inert instead of poisoning it with a detached-reader TypeError', async () => {
    // Node reports a released reader as `TypeError [ERR_INVALID_STATE]: Invalid state: The reader is not
    // attached to a stream`. That message used to be cached as this wrapper's drain failure and reported
    // by error() forever, over a capture that never failed.
    const logged = withResponseLogging(chunked([1, 2, 3]), 100);
    await logged.close();

    assert.deepEqual([...logged.snapshot()], []);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(logged.error(), null);
    await assert.rejects(
      logged.read(),
      error => error.name === 'ClosedResourceError',
    );
  });

  it('a fits-cap capture stays repeatably readable after close (BODY-23, BODY-28)', async () => {
    const logged = withResponseLogging(chunked([1, 2, 3]), 100);
    assert.deepEqual(await readAll(await logged.read()), [1, 2, 3]);
    await logged.close();
    assert.deepEqual(await readAll(await logged.read()), [1, 2, 3]);
    assert.deepEqual([...logged.snapshot()], [1, 2, 3]);
    assert.equal(logged.error(), null);
  });
});

describe('Body.writeTo sink ownership across every body factory on Node (BODY-1, BODY-11, BODY-13)', () => {
  let dir;
  let filePath;
  let emptyPath;

  const stubSerde = {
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

  function trackingSink(overrides = {}) {
    const record = {bytes: 0, closes: 0, aborts: 0, abortReason: undefined};
    const sink = new WritableStream({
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

  function erroringStream(error) {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([1]));
        controller.error(error);
      },
    });
  }

  function emptyStream() {
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dexpace-body-sink-node-'));
    filePath = join(dir, 'payload.bin');
    emptyPath = join(dir, 'empty.bin');
    await writeFile(filePath, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
    await writeFile(emptyPath, new Uint8Array(0));
  });

  after(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  it('closes the sink once and never aborts on success for every body factory', async () => {
    const cases = [
      ['byteArrayBody', () => byteArrayBody(Uint8Array.from([1, 2, 3]))],
      ['byteArrayBody (empty)', () => byteArrayBody(new Uint8Array(0))],
      ['stringBody', () => stringBody('hello')],
      ['stringBody (empty)', () => stringBody('')],
      ['formUrlEncodedBody', () => formUrlEncodedBody({a: 'b'})],
      ['formUrlEncodedBody (empty)', () => formUrlEncodedBody({})],
      ['serdeBody', () => serdeBody({ok: true}, stubSerde)],
      ['streamBody (unknown)', () => streamBody(streamOf([1, 2, 3]))],
      ['streamBody (unknown, empty)', () => streamBody(emptyStream())],
      [
        'streamBody (exact)',
        () => streamBody(streamOf([1, 2, 3]), undefined, 3),
      ],
      ['streamBody (exact, 0)', () => streamBody(emptyStream(), undefined, 0)],
      [
        'multipartBody',
        () => multipartBody([{name: 'a', body: stringBody('x')}], 'B'),
      ],
      ['multipartBody (empty)', () => multipartBody([], 'B')],
      [
        'multipartBody (with fileBody part)',
        () => multipartBody([{name: 'f', body: fileBody(filePath)}], 'B'),
      ],
      ['fileBody (full)', () => fileBody(filePath)],
      ['fileBody (range)', () => fileBody(filePath, {start: 2, count: 4})],
      ['fileBody (count: 0)', () => fileBody(filePath, {start: 0, count: 0})],
      ['fileBody (empty file)', () => fileBody(emptyPath)],
    ];

    for (const [name, create] of cases) {
      const body = create();
      const {sink, record} = trackingSink();
      await body.writeTo(sink);
      assert.equal(record.closes, 1, `${name} must close its sink once`);
      assert.equal(record.aborts, 0, `${name} must not abort on success`);
      if (body.contentLength >= 0) {
        assert.equal(
          record.bytes,
          body.contentLength,
          `${name} byte count must match contentLength`,
        );
      }
    }
  });

  it('fileBody().writeTo() unblocks a progress wrapper awaiting sink close on Node', async () => {
    const body = fileBody(filePath);
    let resolveDone;
    const finished = new Promise(resolve => {
      resolveDone = resolve;
    });
    let seenBytes = 0;
    const progressSink = new WritableStream({
      write(chunk) {
        seenBytes += chunk.byteLength;
      },
      close() {
        resolveDone(seenBytes);
      },
    });
    await body.writeTo(progressSink);
    let timer;
    const total = await Promise.race([
      finished,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('sink close() was never called')),
          200,
        );
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
    assert.equal(total, 8);
    assert.equal(progressSink.locked, false);
  });

  it('aborts the sink and never closes on producer failure across stream, multipart, and file bodies', async () => {
    const truncPath = join(dir, 'trunc.bin');
    await writeFile(truncPath, Uint8Array.from([1, 2, 3, 4, 5, 6]));
    const truncBody = fileBody(truncPath);
    await truncate(truncPath, 2);

    const deletedPath = join(dir, 'deleted.bin');
    await writeFile(deletedPath, Uint8Array.from([1, 2, 3, 4]));
    const deletedBody = fileBody(deletedPath);
    await unlink(deletedPath);

    const cases = [
      [
        'streamBody (unknown, source error)',
        streamBody(erroringStream(new Error('stream broke'))),
      ],
      ['streamBody (exact, short)', streamBody(streamOf([1]), undefined, 5)],
      [
        'multipartBody (failing part)',
        multipartBody(
          [{name: 'p', body: streamBody(streamOf([1]), undefined, 5)}],
          'B',
        ),
      ],
      ['fileBody (truncated)', truncBody],
      ['fileBody (deleted)', deletedBody],
    ];

    for (const [name, body] of cases) {
      const {sink, record} = trackingSink();
      let caught;
      await assert.rejects(body.writeTo(sink), error => {
        caught = error;
        return true;
      });
      assert.equal(record.aborts, 1, `${name} must abort its sink once`);
      assert.equal(
        record.abortReason,
        caught,
        `${name} must abort with the primary error`,
      );
      assert.equal(record.closes, 0, `${name} must never close on failure`);
    }
  });

  it('fileBody() does not let a throwing sink.abort() mask the primary failure, and surfaces sink.close() errors', async () => {
    const truncPath = join(dir, 'trunc-abort.bin');
    await writeFile(truncPath, Uint8Array.from([1, 2, 3, 4, 5, 6]));
    const truncBody = fileBody(truncPath);
    await truncate(truncPath, 1);

    const aborting = trackingSink({
      abort() {
        throw new Error('abort exploded');
      },
    });
    await assert.rejects(
      truncBody.writeTo(aborting.sink),
      /short write: transferred 1 of 6 bytes/,
    );
    assert.equal(aborting.record.aborts, 1);
    assert.equal(aborting.record.closes, 0);
    assert.equal(aborting.sink.locked, false);

    const failingClose = trackingSink({
      close() {
        throw new Error('close exploded');
      },
    });
    await assert.rejects(
      fileBody(filePath).writeTo(failingClose.sink),
      /close exploded/,
    );
    assert.equal(failingClose.record.closes, 1);
    assert.equal(failingClose.record.aborts, 0);
    assert.equal(failingClose.sink.locked, false);
  });

  it('surfaces sink.write() failures without closing across every non-empty body factory', async () => {
    const cases = [
      ['byteArrayBody', () => byteArrayBody(Uint8Array.from([1]))],
      ['stringBody', () => stringBody('hi')],
      ['formUrlEncodedBody', () => formUrlEncodedBody({a: 'b'})],
      ['serdeBody', () => serdeBody({a: 1}, stubSerde)],
      ['streamBody (unknown)', () => streamBody(streamOf([1]))],
      ['streamBody (exact)', () => streamBody(streamOf([1]), undefined, 1)],
      [
        'multipartBody',
        () => multipartBody([{name: 'a', body: stringBody('x')}], 'B'),
      ],
      ['fileBody', () => fileBody(filePath)],
    ];

    for (const [name, create] of cases) {
      const writeError = new Error(`write failed for ${name}`);
      const {sink, record} = trackingSink({
        write() {
          throw writeError;
        },
      });
      await assert.rejects(
        create().writeTo(sink),
        error => error === writeError,
      );
      assert.equal(
        record.closes,
        0,
        `${name} must not close on sink write error`,
      );
    }
  });
});
