// SPDX-License-Identifier: MIT
// packages/core/src/seams/operation.test.ts
// Exercises: SEAM-26 (the four projections default to empty), SEAM-27 (buildRequest's encoding and base-URL
// composition rules, and that a placeholder is satisfied only by an OWN property of pathParams),
// HTTP-7 (a body projected onto a body-forbidding method fails assembly), reusing
// HTTP-29's encodeRfc3986Component for path-segment encoding — including the unpaired-surrogate input it
// cannot encode, which is rejected here rather than allowed to escape as a bare URIError.
import {describe, expect, test} from 'bun:test';
import fc from 'fast-check';
import {
  buildRequest,
  OperationAssemblyError,
  type OperationDescriptor,
} from './operation.js';
import {
  RequestBodyNotAllowedError,
  UrlConstructionError,
} from '../http/errors.js';
import {QueryParams} from '../http/query-params.js';
import {Headers} from '../http/headers.js';

describe('SEAM-26: a parameterless GET overriding only method+path', () => {
  test('assembles a well-formed request with empty headers and no query', () => {
    const request = buildRequest('https://api.example.com', {
      method: 'GET',
      pathTemplate: '/pets',
    });
    expect(request.method).toBe('GET');
    expect(request.url.href).toBe('https://api.example.com/pets');
    expect(request.headers.names()).toEqual([]);
    expect(request.body).toBeUndefined();
  });
});

describe('SEAM-27: worked example', () => {
  test('host/c?sig=.. + /pets assembles to host/c/pets?sig=..&<opquery>', () => {
    const operation: OperationDescriptor = {
      method: 'GET',
      pathTemplate: '/pets',
      query: QueryParams.newBuilder().add('limit', '10').build(),
    };
    const request = buildRequest('https://host/c?sig=abc', operation);
    expect(request.url.pathname).toBe('/c/pets');
    expect(request.url.search).toBe('?sig=abc&limit=10');
  });
});

describe('SEAM-27: base-URL composition rules', () => {
  test('a trailing slash on the base normalizes to one separator', () => {
    const request = buildRequest('https://host/c/', {
      method: 'GET',
      pathTemplate: '/pets',
    });
    expect(request.url.pathname).toBe('/c/pets');
  });

  test('an empty operation path leaves the base untouched', () => {
    const request = buildRequest('https://host/c', {
      method: 'GET',
      pathTemplate: '',
    });
    expect(request.url.pathname).toBe('/c');
  });

  test('an existing base query is preserved with the operation query appended after it', () => {
    const operation: OperationDescriptor = {
      method: 'GET',
      pathTemplate: '/pets',
      query: QueryParams.newBuilder().add('a', '1').build(),
    };
    const request = buildRequest('https://host/c?existing=yes', operation);
    expect(request.url.search).toBe('?existing=yes&a=1');
  });

  test("a dangling separator on the base query is dropped before appending (SEAM-27's parenthetical)", () => {
    const operation: OperationDescriptor = {
      method: 'GET',
      pathTemplate: '/pets',
      query: QueryParams.newBuilder().add('a', '1').build(),
    };
    const request = buildRequest('https://host/c?existing=yes&', operation);
    expect(request.url.search).toBe('?existing=yes&a=1');
  });

  test('a fragment-bearing base is rejected', () => {
    expect(() =>
      buildRequest('https://host/c#frag', {
        method: 'GET',
        pathTemplate: '/pets',
      }),
    ).toThrow(UrlConstructionError);
  });

  test('a malformed base is rejected', () => {
    expect(() =>
      buildRequest('::bad', {method: 'GET', pathTemplate: '/pets'}),
    ).toThrow(UrlConstructionError);
  });

  test('a missing placeholder value throws OperationAssemblyError', () => {
    expect(() =>
      buildRequest('https://host', {method: 'GET', pathTemplate: '/pets/{id}'}),
    ).toThrow(OperationAssemblyError);
  });
});

describe('SEAM-27 (#191): base-URL redaction and userinfo rejection', () => {
  test('a malformed base is rejected without leaking secrets (#191)', () => {
    let caught: unknown;
    try {
      buildRequest('https://user:PASSWORD@bad host/api?api_key=SECRET', {
        method: 'GET',
        pathTemplate: '/pets',
      });
    } catch (e: unknown) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UrlConstructionError);
    const err = caught as UrlConstructionError;
    expect(err.message).not.toContain('user');
    expect(err.message).not.toContain('PASSWORD');
    expect(err.message).not.toContain('SECRET');
    expect(err.cause).toBeUndefined();
  });

  test('a fragment-bearing base redacts secrets in UrlConstructionError (#191)', () => {
    let caught: unknown;
    try {
      buildRequest(
        'https://example.com/api?api_key=SECRET#access_token=FRAGSECRET',
        {method: 'GET', pathTemplate: '/pets'},
      );
    } catch (e: unknown) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UrlConstructionError);
    const err = caught as UrlConstructionError;
    expect(err.message).not.toContain('SECRET');
    expect(err.message).not.toContain('FRAGSECRET');
  });

  test('a base URL carrying userinfo is rejected with a redacted UrlConstructionError (#191)', () => {
    for (const input of [
      'https://alice:PASSWORD@api.example.com/v1?api_key=SECRET',
      new URL('https://alice:PASSWORD@api.example.com/v1?api_key=SECRET'),
    ]) {
      let caught: unknown;
      try {
        buildRequest(input, {method: 'GET', pathTemplate: '/pets'});
      } catch (e: unknown) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(UrlConstructionError);
      const err = caught as UrlConstructionError;
      expect(err.message).not.toContain('alice');
      expect(err.message).not.toContain('PASSWORD');
      expect(err.message).not.toContain('SECRET');
    }
  });
});

import {stringBody} from '../body/simple-bodies.js';

describe('operation headers and body projections are threaded through', () => {
  test('supplied headers and body appear on the built request', () => {
    const headers = Headers.newBuilder().add('X-Trace', 'abc').build();
    const body = stringBody('Fido');
    const request = buildRequest('https://host', {
      method: 'POST',
      pathTemplate: '/pets',
      headers,
      body,
    });
    expect(request.headers.get('x-trace')).toBe('abc');
    expect(request.body).toBe(body);
  });

  // HTTP-7: assembly ends at `Request.Builder.build()`, so the builder's method/body legality check is
  // buildRequest's. Pinned because the throw reaches a caller through `buildRequest` and was absent from
  // its `@throws` list until audit #67 / #68 added it -- an undocumented, unpinned throw path is exactly
  // the kind that a later refactor swallows.
  test('a body on a body-forbidding method throws RequestBodyNotAllowedError', () => {
    expect(() =>
      buildRequest('https://host', {
        method: 'GET',
        pathTemplate: '/pets',
        body: stringBody('Fido'),
      }),
    ).toThrow(RequestBodyNotAllowedError);
  });
});

describe('SEAM-27: dot-segment path-param values are rejected, not silently normalized away', () => {
  // "." and ".." survive RFC 3986 encoding (both are unreserved), and the WHATWG URL parser treats "%2E" the
  // same as "." when it normalizes dot segments — so no encoding can keep them literal. A value of ".." would
  // otherwise rewrite the path (/things/.. → /), the same injection class SEAM-27's %2F rule exists to stop.
  test('a path-param value of "." throws OperationAssemblyError', () => {
    expect(() =>
      buildRequest('https://host', {
        method: 'GET',
        pathTemplate: '/things/{id}',
        pathParams: {id: '.'},
      }),
    ).toThrow(OperationAssemblyError);
  });

  test('a path-param value of ".." throws OperationAssemblyError', () => {
    expect(() =>
      buildRequest('https://host', {
        method: 'GET',
        pathTemplate: '/things/{id}',
        pathParams: {id: '..'},
      }),
    ).toThrow(OperationAssemblyError);
  });
});

describe('SEAM-27: a placeholder is satisfied only by an OWN property of pathParams', () => {
  // `pathParams?.[name]` reached the whole prototype chain, so `{constructor}` against `{}` resolved to
  // `Object`'s own constructor, stringified, and shipped
  // `/users/function%20Object%28%29%20%7B%20%5Bnative%20code%5D%20%7D` instead of failing assembly. Every
  // placeholder MUST have a *supplied* value (SEAM-27); a name the caller never supplied is a missing value
  // whatever `Object.prototype` happens to carry. Measured on the pre-fix tree, audit #67 / #76.
  test.each([
    'constructor',
    'toString',
    'hasOwnProperty',
    'valueOf',
    '__proto__',
  ])(
    'a {%s} placeholder against empty pathParams throws OperationAssemblyError',
    name => {
      expect(() =>
        buildRequest('https://api.example.com', {
          method: 'GET',
          pathTemplate: `/users/{${name}}`,
          pathParams: {},
        }),
      ).toThrow(OperationAssemblyError);
    },
  );

  test('the error names the placeholder, not the inherited member it resolved to', () => {
    expect(() =>
      buildRequest('https://api.example.com', {
        method: 'GET',
        pathTemplate: '/users/{constructor}',
        pathParams: {},
      }),
    ).toThrow(/missing value for path parameter "constructor"/);
  });

  test('an own property named like a prototype member is still honored', () => {
    const request = buildRequest('https://api.example.com', {
      method: 'GET',
      pathTemplate: '/users/{constructor}',
      pathParams: {constructor: 'me'},
    });
    expect(request.url.pathname).toBe('/users/me');
  });

  test('a null-prototype pathParams object still resolves its own keys', () => {
    const pathParams = Object.assign(Object.create(null) as object, {
      id: 'x',
    }) as Record<string, string>;
    const request = buildRequest('https://api.example.com', {
      method: 'GET',
      pathTemplate: '/users/{id}',
      pathParams,
    });
    expect(request.url.pathname).toBe('/users/x');
  });
});

describe('SEAM-27: an unpaired surrogate in a path-param value is rejected', () => {
  // `encodeRfc3986Component` is `encodeURIComponent`, which throws a bare `URIError: URI malformed`
  // on a string with no UTF-8 form. Before audit #67 / #76 that escaped `buildRequest` outside the
  // `DexpaceError` tree and outside its `@throws` list. It is now `OperationAssemblyError`, the
  // class this call site already throws for a path-param value it cannot use.
  test.each([
    ['a lone high surrogate', '\uD800'],
    ['a lone low surrogate', '\uDFFF'],
    ['a lone surrogate inside a longer value', 'ok\uD800ok'],
  ])('%s throws OperationAssemblyError', (_label, value) => {
    expect(() =>
      buildRequest('https://host', {
        method: 'GET',
        pathTemplate: '/things/{id}',
        pathParams: {id: value},
      }),
    ).toThrow(OperationAssemblyError);
  });

  test('a well-formed surrogate pair is ordinary text and is encoded', () => {
    const request = buildRequest('https://host', {
      method: 'GET',
      pathTemplate: '/things/{id}',
      pathParams: {id: '\u{1F600}'},
    });
    expect(request.url.pathname).toBe('/things/%F0%9F%98%80');
  });

  test('the query projection cannot carry one either, from a builder or from parse()', () => {
    // `composeQuery` calls `operationQuery.encode()`, the second `encodeRfc3986Component` path into
    // `buildRequest`. Both ways of obtaining a `QueryParams` are now closed: the builder rejects an
    // unpaired surrogate, `parse` replaces it.
    expect(() => QueryParams.newBuilder().add('c', '\uD800')).toThrow(
      /unpaired surrogate/,
    );
    const request = buildRequest('https://host', {
      method: 'GET',
      pathTemplate: '/things',
      query: QueryParams.parse('c=\uD800'),
    });
    expect(request.url.search).toBe('?c=%EF%BF%BD');
  });

  test('no URIError escapes buildRequest, whatever the descriptor carries (property)', () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.oneof(
            fc.constantFrom('a', '/', '.', '%', ' ', '\u{1F600}'),
            fc
              .integer({min: 0xd800, max: 0xdfff})
              .map(code => String.fromCharCode(code)),
          ),
          minLength: 1,
          maxLength: 6,
        }),
        value => {
          try {
            buildRequest('https://host', {
              method: 'GET',
              pathTemplate: '/things/{id}',
              pathParams: {id: value},
            });
          } catch (e: unknown) {
            expect(e).toBeInstanceOf(OperationAssemblyError);
          }
        },
      ),
      {numRuns: 500},
    );
  });
});

describe('a path-param value containing / is encoded, not split (property)', () => {
  test('holds for arbitrary generated path-param values', () => {
    fc.assert(
      fc.property(
        // "." and ".." are excluded here because buildRequest rejects them by design — the two example tests
        // above pin that behavior; every other string must survive as exactly one path segment.
        fc
          .string({minLength: 1, maxLength: 20})
          .filter(s => s !== '.' && s !== '..'),
        value => {
          const request = buildRequest('https://host', {
            method: 'GET',
            pathTemplate: '/things/{id}',
            pathParams: {id: value},
          });
          const segments = request.url.pathname
            .split('/')
            .filter(segment => segment !== '');
          expect(segments.length).toBe(2);
          expect(segments[0]).toBe('things');
        },
      ),
    );
  });
});
