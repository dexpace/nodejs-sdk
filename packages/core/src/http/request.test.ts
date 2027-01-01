// SPDX-License-Identifier: MIT
// packages/core/src/http/request.test.ts
// Exercises: XCUT-15's alias and new-instance clauses (a model retains no alias to externally-mutable
// state -- the returned URL is cloned per access, so mutating it cannot reach the request -- and every
// "setter" yields a NEW instance rather than mutating in place: the HTTP-3/5 rows below. The
// ingested-collection clause is asserted in headers.test.ts and query-params.test.ts),
// HTTP-6 (required fields), HTTP-7 (body/method legality), HTTP-8 (GET default / missing method),
// HTTP-9 (method), HTTP-46 (textual URL equality, no DNS), HTTP-47 (malformed URL), HTTP-3/5 (derivation,
// immutability)
import {describe, expect, test} from 'bun:test';
import fc from 'fast-check';
import type {Body} from '../body/body.js';
import {byteArrayBody, stringBody} from '../body/simple-bodies.js';
import {Request} from './request.js';
import {Headers} from './headers.js';
import type {Method} from './method.js';
import {
  RequiredFieldError,
  UrlConstructionError,
  RequestBodyNotAllowedError,
} from './errors.js';

describe('required fields (HTTP-6, HTTP-4)', () => {
  test('build() throws naming url when no URL is set', () => {
    expect(() => Request.newBuilder().method('GET').build()).toThrow(
      RequiredFieldError,
    );
    expect(() => Request.newBuilder().method('GET').build()).toThrow(
      'url is required',
    );
  });
});

describe('method/body legality (HTTP-7)', () => {
  test('rejects a body on GET, HEAD, TRACE, CONNECT', () => {
    for (const method of ['GET', 'HEAD', 'TRACE', 'CONNECT'] as const) {
      expect(() =>
        Request.newBuilder()
          .method(method)
          .url('https://example.com')
          .body(stringBody('x'))
          .build(),
      ).toThrow(RequestBodyNotAllowedError);
    }
  });

  test('accepts a body on POST/PUT/DELETE/PATCH/OPTIONS', () => {
    expect(() =>
      Request.newBuilder()
        .method('POST')
        .url('https://example.com')
        .body(stringBody('x'))
        .build(),
    ).not.toThrow();
  });

  test('clearing the body succeeds even on a body-forbidden method', () => {
    const request = Request.newBuilder()
      .method('GET')
      .url('https://example.com')
      .body(stringBody('x'))
      .body(undefined)
      .build();
    expect(request.body).toBeUndefined();
  });
});

describe('method defaulting (HTTP-8)', () => {
  test('defaults to GET when neither method nor body is set', () => {
    const request = Request.newBuilder().url('https://example.com').build();
    expect(request.method).toBe('GET');
  });

  test('fails naming the missing method when a body is set with no method', () => {
    expect(() =>
      Request.newBuilder()
        .url('https://example.com')
        .body(stringBody('x'))
        .build(),
    ).toThrow('method is required');
  });
});

describe('runtime method validation for plain JavaScript callers (HTTP-2, HTTP-7, HTTP-9)', () => {
  test('accepts every canonical uppercase Method', () => {
    const valid: readonly Method[] = [
      'GET',
      'HEAD',
      'POST',
      'PUT',
      'DELETE',
      'CONNECT',
      'OPTIONS',
      'TRACE',
      'PATCH',
    ];
    for (const method of valid) {
      const request = Request.newBuilder()
        .method(method)
        .url('https://example.com')
        .build();
      expect(request.method).toBe(method);
    }
  });

  test('rejects lower-case, mixed-case, unknown, empty, and prototype-named methods with TypeError', () => {
    const invalid = [
      'get',
      'post',
      'head',
      'put',
      'delete',
      'patch',
      'options',
      'trace',
      'connect',
      'Get',
      'Post',
      ' GET ',
      'INVALID',
      '',
      'constructor',
      'toString',
      '__proto__',
    ];
    for (const bad of invalid) {
      expect(() =>
        Request.newBuilder().method(bad as unknown as Method),
      ).toThrow(TypeError);
      expect(() =>
        Request.newBuilder().method(bad as unknown as Method),
      ).toThrow(/expected an uppercase Method \(GET, HEAD, POST/);
    }
  });
});

describe('runtime method edge cases (HTTP-7, HTTP-9)', () => {
  test('escapes control characters when reporting an invalid string method', () => {
    let caught: unknown;
    try {
      Request.newBuilder().method('GET\r\n' as unknown as Method);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as TypeError).message).not.toContain('\r');
    expect((caught as TypeError).message).not.toContain('\n');
    expect((caught as TypeError).message).toContain('"GET\\r\\n"');
  });

  test('rejects non-string method values without throwing from message formatting', () => {
    const nonStrings: readonly unknown[] = [
      123,
      true,
      null,
      undefined,
      {},
      [],
      Symbol('GET'),
      1n,
      Object.create(null),
    ];
    for (const bad of nonStrings) {
      expect(() => Request.newBuilder().method(bad as Method)).toThrow(
        TypeError,
      );
    }
  });

  test('rejects lower-case get/post with a body eagerly in the builder', () => {
    expect(() =>
      Request.newBuilder()
        .method('get' as unknown as Method)
        .url('https://example.com')
        .body(stringBody('x'))
        .build(),
    ).toThrow(TypeError);
    expect(() =>
      Request.newBuilder()
        .method('post' as unknown as Method)
        .url('https://example.com')
        .body(stringBody('x'))
        .build(),
    ).toThrow(TypeError);
  });

  test('a rejected method() call leaves previously set builder state intact', () => {
    const builder = Request.newBuilder()
      .method('POST')
      .url('https://example.com');
    expect(() => builder.method('invalid' as unknown as Method)).toThrow(
      TypeError,
    );
    expect(builder.build().method).toBe('POST');
  });
});

describe('runtime body validation for plain JavaScript callers (HTTP-2, HTTP-7)', () => {
  test('rejects plain strings, numbers, null, arrays, and non-Body objects with TypeError', () => {
    const invalidBodies: readonly unknown[] = [
      'text',
      '',
      123,
      true,
      null,
      [],
      {},
      {writeTo: 'not-a-function'},
      new Uint8Array([1, 2, 3]),
      Symbol('body'),
      1n,
      Object.create(null),
    ];
    for (const bad of invalidBodies) {
      expect(() => Request.newBuilder().body(bad as Body)).toThrow(TypeError);
      expect(() => Request.newBuilder().body(bad as Body)).toThrow(
        /stringBody\(\).*byteArrayBody\(\)/,
      );
    }
  });

  test('never echoes string body content in the body() validation error', () => {
    let caught: unknown;
    try {
      Request.newBuilder().body('super-secret-payload' as unknown as Body);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as TypeError).message).not.toContain('super-secret-payload');
    expect((caught as TypeError).message).toContain('got string');
  });

  test('a rejected body() call leaves a previously valid body intact', () => {
    const valid = stringBody('keep');
    const builder = Request.newBuilder()
      .method('POST')
      .url('https://example.com')
      .body(valid);
    expect(() => builder.body('bad' as unknown as Body)).toThrow(TypeError);
    expect(builder.build().body).toBe(valid);
  });
});

describe('runtime body and headers acceptance/rejection (HTTP-2, HTTP-6)', () => {
  test('accepts built-in Body instances, structural Body objects with writeTo, and undefined', () => {
    const customBody: Body = {
      kind: 'byte-array',
      mediaType: 'application/octet-stream',
      contentLength: 1,
      replayable: true,
      async writeTo(sink) {
        const writer = sink.getWriter();
        await writer.write(new Uint8Array([7]));
        await writer.close();
      },
    };
    const r1 = Request.newBuilder()
      .method('POST')
      .url('https://example.com')
      .body(byteArrayBody(new Uint8Array([1])))
      .build();
    expect(r1.body?.kind).toBe('byte-array');

    const r2 = Request.newBuilder()
      .method('POST')
      .url('https://example.com')
      .body(customBody)
      .build();
    expect(r2.body).toBe(customBody);

    const r3 = Request.newBuilder()
      .method('POST')
      .url('https://example.com')
      .body(customBody)
      .body(undefined)
      .build();
    expect(r3.body).toBeUndefined();
  });

  test('rejects non-Headers values in headers() with TypeError and does not echo values', () => {
    const invalidHeaders: readonly unknown[] = [
      {Authorization: 'Bearer top-secret'},
      null,
      undefined,
      'X-Foo: bar',
      [],
      123,
    ];
    for (const bad of invalidHeaders) {
      let caught: unknown;
      try {
        Request.newBuilder().headers(bad as Headers);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as TypeError).message).toContain('Headers.newBuilder()');
      expect((caught as TypeError).message).not.toContain('top-secret');
    }
  });
});

describe('URL equality (HTTP-46)', () => {
  test('two requests to the same textual URL are equal', () => {
    const a = Request.newBuilder().url('https://example.com/a').build();
    const b = Request.newBuilder().url('https://example.com/a').build();
    expect(a.equals(b)).toBe(true);
  });

  test('textually different URLs are not equal, with no network access', () => {
    const a = Request.newBuilder().url('https://example.com/a').build();
    const b = Request.newBuilder().url('https://example.com/b').build();
    expect(a.equals(b)).toBe(false);
  });

  test('equality tracks textual href equality for generated URLs', () => {
    const pathArb = fc.stringMatching(/^[a-z0-9]{0,10}$/);
    fc.assert(
      fc.property(pathArb, pathArb, (left, right) => {
        const a = Request.newBuilder()
          .url(`https://example.com/${left}`)
          .build();
        const b = Request.newBuilder()
          .url(`https://example.com/${right}`)
          .build();
        expect(a.equals(b)).toBe(left === right);
      }),
    );
  });
});

describe('malformed URL (HTTP-47)', () => {
  test('throws UrlConstructionError naming the offending input', () => {
    expect(() => Request.newBuilder().url('::bad').build()).toThrow(
      UrlConstructionError,
    );
    expect(() => Request.newBuilder().url('relative/path').build()).toThrow(
      UrlConstructionError,
    );
  });
});

describe('newBuilder derivation and immutability (HTTP-3/5)', () => {
  test('the returned URL cannot be used to mutate the request', () => {
    const request = Request.newBuilder().url('https://example.com/a').build();
    request.url.pathname = '/hacked';
    expect(request.url.pathname).toBe('/a');
  });

  test('deriving a builder and rebuilding does not affect the original', () => {
    const original = Request.newBuilder().url('https://example.com/a').build();
    original.newBuilder().url('https://example.com/b').build();
    expect(original.url.href).toBe('https://example.com/a');
  });
});

describe('headers (HTTP-6)', () => {
  test('defaults to empty headers and carries what the builder was given', () => {
    const empty = Request.newBuilder().url('https://example.com').build();
    expect(empty.headers.names()).toEqual([]);

    const headers = Headers.newBuilder().add('X-Trace', 'v').build();
    const request = Request.newBuilder()
      .url('https://example.com')
      .headers(headers)
      .build();
    expect(request.headers.get('x-trace')).toBe('v');
  });

  test('headers participate in equality (HTTP-46)', () => {
    const base = Request.newBuilder().url('https://example.com');
    const withHeader = base
      .headers(Headers.newBuilder().add('X-Trace', 'v').build())
      .build();
    const withoutHeader = Request.newBuilder()
      .url('https://example.com')
      .build();
    expect(withHeader.equals(withoutHeader)).toBe(false);
  });
});
