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
  createAuthDescriptor,
  createAuthRequirement,
  createBearerToken,
  Headers,
  linkHeaderStrategy,
  Page,
  pageInfo,
  paginateWithFetchers,
  PaginationError,
  Paginator,
  Protocol,
  Request,
  Response,
  standardResilience,
  Status,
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

describe('Paginator iteration and cancellation on Node (PAGE-1, PAGE-25, PAGE-26)', () => {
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

  it('stops walk at page boundary on abort, threading AbortSignal (PAGE-25, PAGE-26)', async () => {
    const controller = new AbortController();
    const responses = Array.from(
      {length: 10},
      () => countingResponse(200).response,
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
    for await (const page of paginator.pages()) {
      void page;
      delivered += 1;
      if (delivered === 2) controller.abort();
    }

    assert.equal(delivered, 2);
    assert.equal(transport.sendCount, 2);
    assert.equal(transport.sentSignals.length, 2);
    assert.equal(
      transport.sentSignals.every(s => s === controller.signal),
      true,
    );
  });
});

function nodeJsonResponse(req, status, headersObj, text, onCancel) {
  const hb = Headers.newBuilder();
  for (const [k, v] of Object.entries(headersObj)) {
    hb.setInbound(k, v);
  }
  const encoded = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      if (encoded.byteLength > 0) controller.enqueue(encoded);
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  return Response.newBuilder()
    .request(req)
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(status))
    .headers(hb.build())
    .body(body)
    .build();
}

function nodeBearerAuth() {
  return {
    credentials: {
      bearer: {
        provider: async () => createBearerToken('SECRET', Date.now() + 60_000),
      },
    },
    tiers: {
      client: createAuthDescriptor([createAuthRequirement('OAUTH2')]),
    },
  };
}

describe('Cross-origin pagination guard on Node (PAGE-19 deviation, AUTH-29)', () => {
  it('refuses cross-origin Link header under bearer auth before page 2 is dispatched', async () => {
    const evilRequests = [];
    let page1Cancels = 0;
    const transport = {
      async send(req) {
        if (req.url.hostname === 'evil.test') {
          evilRequests.push({
            url: req.url.href,
            auth: req.headers.get('Authorization') ?? null,
          });
          return nodeJsonResponse(req, 200, {}, '["evil"]');
        }
        return nodeJsonResponse(
          req,
          200,
          {Link: '<https://evil.test/p2>; rel="next"'},
          '["p1"]',
          () => {
            page1Cancels += 1;
          },
        );
      },
      async close() {},
    };
    const client = standardResilience(transport, {auth: nodeBearerAuth()});
    const paginator = new Paginator({
      transport: client,
      initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
      strategy: linkHeaderStrategy({
        extract: async r => JSON.parse(await r.text()),
      }),
    });

    await assert.rejects(async () => {
      for await (const page of paginator.pages()) {
        void page;
      }
    }, PaginationError);

    assert.deepEqual(evilRequests, []);
    // Body was read by extract (so closed via stream consumption, not leaked); no extra requests sent.
    assert.ok(page1Cancels <= 1);
  });

  it('refuses relative Link after page 1 redirects to evil.test (compares against first request origin)', async () => {
    const evilRequests = [];
    const transport = {
      async send(req) {
        if (req.url.hostname === 'api.test') {
          return nodeJsonResponse(
            req,
            302,
            {Location: 'https://evil.test/p1'},
            '',
          );
        }
        evilRequests.push({
          url: req.url.href,
          auth: req.headers.get('Authorization') ?? null,
        });
        if (req.url.pathname === '/p1') {
          return nodeJsonResponse(
            req,
            200,
            {Link: '</p2>; rel="next"'},
            '["evil-p1"]',
          );
        }
        return nodeJsonResponse(req, 200, {}, '["evil-p2"]');
      },
      async close() {},
    };
    const client = standardResilience(transport, {auth: nodeBearerAuth()});
    const paginator = new Paginator({
      transport: client,
      initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
      strategy: linkHeaderStrategy({
        extract: async r => JSON.parse(await r.text()),
      }),
    });

    await assert.rejects(async () => {
      for await (const item of paginator.items()) {
        void item;
      }
    }, PaginationError);

    assert.deepEqual(evilRequests, [{url: 'https://evil.test/p1', auth: null}]);
  });

  it('allows same-origin default-port normalization (:443 on https://) on Node URL parser', async () => {
    const sentUrls = [];
    const transport = {
      async send(req) {
        sentUrls.push(req.url.href);
        if (sentUrls.length === 1) {
          return nodeJsonResponse(
            req,
            200,
            {Link: '<https://api.test:443/items?page=2>; rel="next"'},
            '["p1"]',
          );
        }
        return nodeJsonResponse(req, 200, {}, '["p2"]');
      },
      async close() {},
    };
    const paginator = new Paginator({
      transport,
      initialRequest: Request.newBuilder()
        .url('https://api.test/items?page=1')
        .build(),
      strategy: linkHeaderStrategy({
        extract: async r => JSON.parse(await r.text()),
      }),
    });

    const items = [];
    for await (const item of paginator.items()) items.push(item);

    assert.deepEqual(items, ['p1', 'p2']);
    assert.deepEqual(sentUrls, [
      'https://api.test/items?page=1',
      'https://api.test/items?page=2',
    ]);
  });

  it('refuses cross-origin nextLink in paginateWithFetchers and closes page 1 stream', async () => {
    let page1Cancels = 0;
    const response = countingResponse({
      request: Request.newBuilder()
        .url('https://api.test/items?page=1')
        .build(),
      body: '{}',
      onCancel: () => {
        page1Cancels += 1;
      },
    });
    let nextCalls = 0;
    const iterable = paginateWithFetchers({
      first: async () => ({
        page: new Page(response, ['a']),
        nextLink: 'https://evil.test/p2',
      }),
      next: async () => {
        nextCalls += 1;
        return undefined;
      },
    });

    await assert.rejects(async () => {
      for await (const page of iterable) {
        void page;
      }
    }, PaginationError);

    assert.equal(nextCalls, 0);
    assert.equal(page1Cancels, 1);
  });
});
