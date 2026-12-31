// SPDX-License-Identifier: MIT
// tests/node-conformance/pagination.test.mjs
//
// Phase 6c's runtime-divergent surface, run against the BUILT artifact on real Node.
//
// Three things in this phase are runtime-divergent across Bun and Node:
//   1. Explicit Resource Management: `Page` installs `[Symbol.asyncDispose]` delegating to `close()`,
//      guarded on the symbol existing — it postdates `engines.node`'s >=20.3 floor (it arrived in 20.4),
//      so this suite's 20.3.0 matrix leg must assert its ABSENCE, not skip the check.
//   2. `AbortSignal` integration: threading signal into every request exchange and halting pagination walks at boundaries.
//   3. `Response.close()` cancelling active `ReadableStream` bodies upon advance, early break, or completion.
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  CancellationError,
  HttpStatusError,
  Page,
  pageInfo,
  PaginationError,
  Paginator,
  Protocol,
  Request,
  Response,
  Status,
  TransportFailureError,
} from '@dexpace/core';
import {
  FakeTransport,
  countingResponse,
} from '../../packages/core/dist/testing/fake-transport.js';

describe('Page explicit resource management on Node (PAGE-3, PAGE-12)', () => {
  // Never index with a bare `Symbol.asyncDispose`. On the >=20.3 floor it is `undefined`, so
  // `page[Symbol.asyncDispose]` reads `page['undefined']` — which used to resolve to a junk prototype
  // entry left by an unguarded `async [Symbol.asyncDispose]()` class member and made this very
  // assertion pass on a Page that could not be disposed at all. Branch on the symbol instead, and
  // check the junk key is gone on both legs.
  it('leaves no "undefined" prototype key on any Node version (guarded install)', () => {
    const {response} = countingResponse(200);
    const page = new Page(response, ['item-1']);
    assert.ok(
      !Object.getOwnPropertyNames(Object.getPrototypeOf(page)).includes(
        'undefined',
      ),
      'Page.prototype carries an "undefined" key: [Symbol.asyncDispose] was declared as a plain class member ahead of the floor bump',
    );
    assert.equal(typeof page.close, 'function');
  });

  it('disposes the page via Symbol.asyncDispose, releasing the response body', async t => {
    if (typeof Symbol.asyncDispose !== 'symbol') {
      t.skip(
        `Symbol.asyncDispose is absent on ${process.version} (arrives in 20.4); the guarded install is correctly a no-op here`,
      );
      return;
    }
    const {response, cancelCount} = countingResponse(200);
    const page = new Page(response, ['item-1', 'item-2']);

    assert.equal(typeof page[Symbol.asyncDispose], 'function');
    assert.deepEqual(page.items, ['item-1', 'item-2']);

    await page[Symbol.asyncDispose]();
    assert.equal(cancelCount(), 1);
    // Metadata survives close (PAGE-2)
    assert.deepEqual(page.items, ['item-1', 'item-2']);
    assert.equal(page.status.code, 200);
  });
});

describe('Paginator iteration, status errors, and cancellation on Node (PAGE-1, PAGE-25, PAGE-26)', () => {
  it('walks pages and items, closing responses before yielding items (PAGE-11)', async () => {
    const closed = [];
    const r1 = countingResponse({body: '{}', onCancel: () => closed.push(0)});
    const r2 = countingResponse({body: '{}', onCancel: () => closed.push(1)});

    const transport = new FakeTransport([r1, r2]);

    let parseCount = 0;
    const strategy = {
      parse: async () => {
        parseCount += 1;
        const nextReq =
          parseCount === 1
            ? Request.newBuilder()
                .method('GET')
                .url('https://api.test/items?page=2')
                .build()
            : undefined;
        return pageInfo([`item-${parseCount}`], nextReq);
      },
    };

    const initialRequest = Request.newBuilder()
      .method('GET')
      .url('https://api.test/items?page=1')
      .build();

    const paginator = new Paginator({
      transport,
      strategy,
      initialRequest,
    });

    const items = [];
    for await (const item of paginator.items()) {
      items.push(item);
    }

    assert.deepEqual(items, ['item-1', 'item-2']);
    assert.deepEqual(closed, [0, 1]);
    assert.equal(transport.sendCount, 2);
  });

  it('stops walk at page boundary on abort, closes the held page, and throws CancellationError (PAGE-25, PAGE-26)', async () => {
    const controller = new AbortController();
    const reason = new Error('node abort');
    const closed = [];
    const responses = Array.from({length: 10}, (_, index) =>
      countingResponse({
        status: 200,
        body: '{}',
        onCancel: () => closed.push(index),
      }),
    );
    const transport = new FakeTransport(responses);

    const strategy = {
      parse: async (_res, template) => {
        return pageInfo(['x'], template);
      },
    };

    const initialRequest = Request.newBuilder()
      .method('GET')
      .url('https://api.test/items')
      .build();

    const paginator = new Paginator({
      transport,
      strategy,
      initialRequest,
      signal: controller.signal,
    });

    let delivered = 0;
    await assert.rejects(
      async () => {
        for await (const page of paginator.pages()) {
          void page;
          delivered += 1;
          if (delivered === 2) controller.abort(reason);
        }
      },
      err => {
        assert.ok(err instanceof CancellationError);
        assert.equal(err.cause, reason);
        return true;
      },
    );

    assert.equal(delivered, 2);
    assert.deepEqual(closed, [0, 1]);
    assert.equal(transport.sendCount, 2);
    assert.equal(transport.sentSignals.length, 2);
    assert.equal(
      transport.sentSignals.every(s => s === controller.signal),
      true,
    );
  });

  it('throws TransportFailureError when AbortSignal.timeout fires between pages on Node (XCUT-3, PAGE-26)', async () => {
    const signal = AbortSignal.timeout(5);
    const responses = Array.from(
      {length: 5},
      () => countingResponse(200).response,
    );
    const transport = new FakeTransport(responses);
    const strategy = {
      parse: async (_res, template) => pageInfo(['a', 'b'], template),
    };
    const initialRequest = Request.newBuilder()
      .method('GET')
      .url('https://api.test/items')
      .build();

    const paginator = new Paginator({
      transport,
      strategy,
      initialRequest,
      signal,
    });

    const waitForAbort = () =>
      signal.aborted
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              reject(new Error('timed out waiting for AbortSignal.timeout'));
            }, 5_000);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              {once: true},
            );
          });

    const seen = [];
    await assert.rejects(
      async () => {
        for await (const item of paginator.items()) {
          seen.push(item);
          if (seen.length === 2) {
            await waitForAbort();
          }
        }
      },
      err => {
        assert.ok(err instanceof TransportFailureError);
        assert.ok(!(err instanceof CancellationError));
        assert.equal(err.cause?.name, 'TimeoutError');
        return true;
      },
    );

    assert.deepEqual(seen, ['a', 'b']);
    assert.equal(transport.sendCount, 1);
  });

  it('rejects non-2xx HTTP 500 on page 2 with HttpStatusError, drains/closes response, and skips strategy', async () => {
    const initialRequest = Request.newBuilder()
      .method('GET')
      .url('https://api.test/items?page=1')
      .build();

    let page1Closed = false;
    const r1 = countingResponse({
      status: 200,
      body: '{}',
      onCancel: () => {
        page1Closed = true;
      },
    });
    let page2Released = false;
    const r2 = Response.newBuilder()
      .request(initialRequest)
      .protocol(Protocol.HTTP_1_1)
      .status(Status.of(500))
      .body(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('server exploded'));
          },
          pull(controller) {
            page2Released = true;
            controller.close();
          },
        }),
      )
      .build();

    const transport = new FakeTransport([r1, r2]);
    let parseCount = 0;
    const strategy = {
      parse: async (_res, template) => {
        parseCount += 1;
        return pageInfo(
          [`item-${parseCount}`],
          parseCount === 1 ? template : undefined,
        );
      },
    };

    const paginator = new Paginator({
      transport,
      strategy,
      initialRequest,
    });

    const seen = [];
    await assert.rejects(
      async () => {
        for await (const item of paginator.items()) {
          seen.push(item);
        }
      },
      err => {
        assert.ok(err instanceof HttpStatusError);
        assert.equal(err.status, 500);
        assert.equal(err.preview(), 'server exploded');
        return true;
      },
    );

    assert.deepEqual(seen, ['item-1']);
    assert.equal(parseCount, 1);
    assert.equal(page1Closed, true);
    assert.equal(page2Released, true);
  });

  it('rejects before any send when the signal is already aborted on Node (PAGE-25, PAGE-26)', async () => {
    const controller = new AbortController();
    const reason = new Error('pre-aborted');
    controller.abort(reason);
    const transport = new FakeTransport([countingResponse(200).response]);
    const paginator = new Paginator({
      transport,
      initialRequest: Request.newBuilder()
        .method('GET')
        .url('https://api.test/items')
        .build(),
      strategy: {
        parse: async () => pageInfo(['x']),
      },
      signal: controller.signal,
    });

    await assert.rejects(
      async () => {
        for await (const item of paginator.items()) {
          void item;
        }
      },
      err => {
        assert.ok(err instanceof CancellationError);
        assert.equal(err.cause, reason);
        return true;
      },
    );

    assert.equal(transport.sendCount, 0);
  });

  it('rejects non-2xx non-error status (302) with PaginationError and closes response without calling strategy', async () => {
    const {response, cancelCount} = countingResponse(302);
    let parseCalls = 0;
    const paginator = new Paginator({
      transport: new FakeTransport([response]),
      initialRequest: Request.newBuilder()
        .method('GET')
        .url('https://api.test/items')
        .build(),
      strategy: {
        parse: async () => {
          parseCalls += 1;
          return pageInfo(['x']);
        },
      },
    });

    await assert.rejects(
      async () => {
        for await (const page of paginator.pages()) {
          void page;
        }
      },
      err => {
        assert.ok(err instanceof PaginationError);
        assert.match(err.message, /302/);
        return true;
      },
    );

    assert.equal(parseCalls, 0);
    assert.equal(cancelCount(), 1);
  });
});
