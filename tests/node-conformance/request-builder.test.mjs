// SPDX-License-Identifier: MIT
// tests/node-conformance/request-builder.test.mjs
//
// Plain JavaScript caller validation against the built `@dexpace/core`, `@dexpace/transport-fetch`,
// and `@dexpace/transport-undici` packages (issue #182).
//
// Exercises: HTTP-2 (construction invariants), HTTP-7 (method/body legality fails in the builder
// rather than diverging across transports), HTTP-8 (missing method with body), HTTP-9 (canonical
// uppercase method tokens), SEAM-27 (buildRequest enforces RequestBuilder validation).
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, before, describe, it} from 'node:test';
import {
  buildRequest,
  Headers,
  Request,
  RequestBodyNotAllowedError,
  stringBody,
} from '@dexpace/core';
import {fetchTransport} from '@dexpace/transport-fetch';
import {undiciTransport} from '@dexpace/transport-undici';

describe('RequestBuilder runtime validation for plain JavaScript callers (HTTP-7, HTTP-9)', () => {
  let server;
  let origin;

  before(async () => {
    server = createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(
          JSON.stringify({
            method: req.method,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
    });
    await new Promise(resolve => {
      server.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    const address = server.address();
    origin = `http://127.0.0.1:${String(address.port)}`;
  });

  after(async () => {
    await new Promise((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve(undefined)));
    });
  });

  it('keeps RequestBodyNotAllowedError for uppercase GET with a body (HTTP-7)', () => {
    assert.throws(
      () =>
        Request.newBuilder()
          .method('GET')
          .url(`${origin}/items`)
          .body(stringBody('x'))
          .build(),
      RequestBodyNotAllowedError,
    );
  });

  it('rejects lower-case methods in the builder before any transport diverges', () => {
    for (const bad of ['get', 'post', 'head', 'put', 'delete', 'patch']) {
      assert.throws(
        () =>
          Request.newBuilder()
            .method(bad)
            .url(`${origin}/items`)
            .body(stringBody('x'))
            .build(),
        error => {
          assert.ok(error instanceof TypeError);
          assert.match(error.message, /expected an uppercase Method/);
          return true;
        },
      );
    }
  });

  it('rejects unknown, empty, and non-string methods in the builder', () => {
    for (const bad of ['INVALID', '', ' GET ', 123, null, undefined, {}, []]) {
      assert.throws(
        () => Request.newBuilder().method(bad).url(`${origin}/items`).build(),
        TypeError,
      );
    }
  });

  it('rejects plain strings and non-Body values eagerly instead of failing late in send()', () => {
    const invalidBodies = [
      'text',
      'secret-body-value',
      123,
      true,
      null,
      [],
      {},
      {writeTo: 'not-a-function'},
      new Uint8Array([1, 2, 3]),
    ];
    for (const bad of invalidBodies) {
      assert.throws(
        () =>
          Request.newBuilder()
            .method('POST')
            .url(`${origin}/items`)
            .body(bad)
            .build(),
        error => {
          assert.ok(error instanceof TypeError);
          assert.match(error.message, /stringBody\(\)/);
          assert.ok(!error.message.includes('secret-body-value'));
          return true;
        },
      );
    }
  });

  it('rejects plain objects and native Headers passed to headers() in the builder', () => {
    for (const bad of [
      {Authorization: 'Bearer secret-header-value'},
      new globalThis.Headers({'x-test': '1'}),
      null,
      undefined,
      'x-test: 1',
    ]) {
      assert.throws(
        () => Request.newBuilder().url(`${origin}/items`).headers(bad).build(),
        error => {
          assert.ok(error instanceof TypeError);
          assert.match(error.message, /Headers\.newBuilder\(\)/);
          assert.ok(!error.message.includes('secret-header-value'));
          return true;
        },
      );
    }
  });

  it('rejects bad methods, bodies, and headers passed through buildRequest()', () => {
    assert.throws(
      () => buildRequest(origin, {method: 'post', pathTemplate: '/items'}),
      TypeError,
    );
    assert.throws(
      () =>
        buildRequest(origin, {
          method: 'POST',
          pathTemplate: '/items',
          body: 'text',
        }),
      TypeError,
    );
    assert.throws(
      () =>
        buildRequest(origin, {
          method: 'POST',
          pathTemplate: '/items',
          headers: {'x-test': '1'},
        }),
      TypeError,
    );
  });

  it('sends valid uppercase POST with stringBody and custom Body identically on both transports', async () => {
    const transports = [
      ['fetch', fetchTransport()],
      ['undici', undiciTransport()],
    ];
    try {
      for (const [, transport] of transports) {
        const req1 = Request.newBuilder()
          .method('POST')
          .url(`${origin}/items`)
          .headers(Headers.newBuilder().set('X-Mode', 'string').build())
          .body(stringBody('hello'))
          .build();
        const res1 = await transport.send(req1);
        assert.equal(res1.status.code, 200);
        assert.deepEqual(JSON.parse(await res1.text()), {
          method: 'POST',
          body: 'hello',
        });

        const customBody = {
          kind: 'byte-array',
          mediaType: 'text/plain',
          contentLength: 6,
          replayable: true,
          async writeTo(sink) {
            const writer = sink.getWriter();
            await writer.write(new TextEncoder().encode('custom'));
            await writer.close();
          },
        };
        const req2 = Request.newBuilder()
          .method('POST')
          .url(`${origin}/items`)
          .body(customBody)
          .build();
        const res2 = await transport.send(req2);
        assert.equal(res2.status.code, 200);
        assert.deepEqual(JSON.parse(await res2.text()), {
          method: 'POST',
          body: 'custom',
        });
      }
    } finally {
      for (const [, transport] of transports) {
        await transport.close();
      }
    }
  });
});
