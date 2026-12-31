// SPDX-License-Identifier: MIT
// packages/core/src/pagination/paginator.test.ts
// Exercises: PAGE-1 (both views over one walk, server order across boundaries), PAGE-6 (page-lazy, zero
// exchanges before the first probe), PAGE-7 (forward-only, idempotent end probes), PAGE-8 (independent
// iterations), PAGE-9/PAGE-10 (cap), PAGE-36 (options on every page), AUTH-29 / PAGE-19 deviation
// (cross-origin pagination guard).
import {expect, test} from 'bun:test';
import type {AuthStepSettings} from '../auth/auth-step.js';
import {ApiKeyCredential, createBearerToken} from '../auth/credential.js';
import {createAuthDescriptor} from '../auth/descriptor.js';
import {standardResilience} from '../auth/preset.js';
import {createAuthRequirement} from '../auth/requirement.js';
import {Headers} from '../http/headers.js';
import {Protocol} from '../http/protocol.js';
import {Request} from '../http/request.js';
import {RequestOptions} from '../http/request-options.js';
import {Response} from '../http/response.js';
import {Status} from '../http/status.js';
import type {Transport} from '../seams/transport.js';
import {FakeTransport, countingResponse} from '../testing/fake-transport.js';
import {PaginationError} from './errors.js';
import {pageInfo, type PageInfo} from './page.js';
import {Paginator} from './paginator.js';
import {linkHeaderStrategy} from './strategies.js';
import type {PaginationStrategy} from './strategy.js';

/** Three pages of two items each, then end. Reads a page number off a header the FakeTransport stamps. */
function threePageStrategy(): PaginationStrategy<string> {
  return {
    parse(_response: Response, template: Request): Promise<PageInfo<string>> {
      const page = Number(template.url.searchParams.get('page') ?? '1');
      const items = [`p${String(page)}i1`, `p${String(page)}i2`];
      if (page >= 3) return Promise.resolve(pageInfo(items));
      const next = template
        .newBuilder()
        .url(new URL(`https://api.test/items?page=${String(page + 1)}`))
        .build();
      return Promise.resolve(pageInfo(items, next));
    },
  };
}

/** A server that never advances: every page reports another page after it. */
function neverEndingStrategy(): PaginationStrategy<string> {
  return {
    parse(_response: Response, template: Request): Promise<PageInfo<string>> {
      return Promise.resolve(pageInfo(['x'], template));
    },
  };
}

function transportOf(pages: number): FakeTransport {
  return new FakeTransport(
    Array.from({length: pages}, (_unused, index) =>
      countingResponse({
        status: 200,
        headers: {'X-Page': String(index + 1)},
        body: '{}',
      }),
    ),
  );
}

/**
 * A `Request` stand-in carrying the two members the engine and the strategies actually touch: `url`, and a
 * `newBuilder()` chain for `PAGE-23`'s swap-only-the-URL rewrite.
 *
 * `newBuilder()` is not optional here — `threePageStrategy` below calls it on every non-terminal page, so a bare
 * `{url}` cast would fail on the first parse with `template.newBuilder is not a function`, in every test in this
 * file that walks more than one page.
 */
const requestAt = (href: string): Request =>
  ({
    url: new URL(href),
    newBuilder() {
      let target = new URL(href);
      return {
        url(next: URL) {
          target = next;
          return this;
        },
        build: () => requestAt(target.href),
      };
    },
  }) as unknown as Request;

const initialRequest = (): Request =>
  requestAt('https://api.test/items?page=1');

test('the item view flattens all pages in server order (PAGE-1)', async () => {
  const paginator = new Paginator({
    transport: transportOf(3),
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  const seen: string[] = [];
  for await (const item of paginator.items()) seen.push(item);
  expect(seen).toEqual(['p1i1', 'p1i2', 'p2i1', 'p2i2', 'p3i1', 'p3i2']);
});

test('the page view yields exactly three pages with their own status and headers (PAGE-1)', async () => {
  const paginator = new Paginator({
    transport: transportOf(3),
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  const pages = [];
  for await (const page of paginator.pages()) pages.push(page);
  expect(pages).toHaveLength(3);
  expect(pages.map(p => p.headers.get('X-Page'))).toEqual(['1', '2', '3']);
  expect(pages[0]?.status.code).toBe(200);
});

test('constructing the paginator and obtaining the iterator trigger zero exchanges (PAGE-6)', async () => {
  const transport = transportOf(3);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  const iterable = paginator.items();
  const iterator = iterable[Symbol.asyncIterator]();
  expect(transport.sendCount).toBe(0);

  await iterator.next();
  expect(transport.sendCount).toBe(1);
});

test('exactly one exchange occurs per page consumed (PAGE-6)', async () => {
  const transport = transportOf(3);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  for await (const _page of paginator.pages()) {
    /* drain */
  }
  expect(transport.sendCount).toBe(3);
});

test('no exchange happens past the terminal page, and end probes are idempotent (PAGE-7)', async () => {
  const transport = transportOf(3);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  const iterator = paginator.items()[Symbol.asyncIterator]();
  while (!(await iterator.next()).done) {
    /* drain */
  }
  expect((await iterator.next()).done).toBe(true);
  expect((await iterator.next()).done).toBe(true);
  expect(transport.sendCount).toBe(3);
});

test('two independent iterations each drive a full fetch sequence with equal results (PAGE-8)', async () => {
  const transport = transportOf(6);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
  });
  const first: string[] = [];
  for await (const item of paginator.items()) first.push(item);
  const second: string[] = [];
  for await (const item of paginator.items()) second.push(item);
  expect(second).toEqual(first);
  expect(transport.sendCount).toBe(6);
});

test('the cap stops a non-advancing server at exactly N exchanges (PAGE-9)', async () => {
  const transport = transportOf(10);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: neverEndingStrategy(),
    maxPages: 4,
  });
  for await (const _page of paginator.pages()) {
    /* drain */
  }
  expect(transport.sendCount).toBe(4);
});

test.each([0, -1, 1.5, Number.NaN])(
  'a cap of %p is rejected at construction, not lazily (PAGE-9)',
  maxPages => {
    expect(
      () =>
        new Paginator({
          transport: transportOf(1),
          initialRequest: initialRequest(),
          strategy: threePageStrategy(),
          maxPages: maxPages,
        }),
    ).toThrow(PaginationError);
  },
);

test('the default cap is effectively unbounded (PAGE-10)', async () => {
  const transport = transportOf(500);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: neverEndingStrategy(),
  });
  let count = 0;
  for await (const _page of paginator.pages()) {
    count += 1;
    if (count === 400) break;
  }
  expect(count).toBe(400);
});

test('per-call options reach every page exchange, not just the first (PAGE-36)', async () => {
  const transport = transportOf(3);
  // Deliberately NOT `RequestOptions.EMPTY`. The failure PAGE-36 guards is an engine that honours the caller's
  // options on page 1 and falls back to the default on pages 2..N — and against `EMPTY` that bug is invisible,
  // because the substituted default IS `EMPTY`. A distinctive instance makes the identity assertion bite.
  // (Use whichever HTTP-3 `newBuilder()` setter Phase 1 actually shipped; the only thing that matters here is
  // that `options !== RequestOptions.EMPTY`.)
  const options = RequestOptions.EMPTY.newBuilder().timeoutMs(1_234).build();
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: threePageStrategy(),
    options,
  });
  for await (const _page of paginator.pages()) {
    /* drain */
  }
  expect(transport.sentOptions).toHaveLength(3);
  expect(transport.sentOptions.every(o => o === options)).toBe(true);
});

// ---- cross-origin pagination guard (PAGE-19 deviation, AUTH-29, issue #185) ----

function textResponse(
  request: Request,
  init: {
    readonly status?: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly text?: string;
  } = {},
): Response {
  const hb = Headers.newBuilder();
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    hb.setInbound(name, value);
  }
  const bytes = new TextEncoder().encode(init.text ?? '["item"]');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
  return Response.newBuilder()
    .request(request)
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(init.status ?? 200))
    .headers(hb.build())
    .body(body)
    .build();
}

function bearerAuthSettings(): AuthStepSettings {
  return {
    credentials: {
      bearer: {
        provider: () =>
          Promise.resolve(createBearerToken('SECRET', Date.now() + 60_000)),
      },
    },
    tiers: {
      client: createAuthDescriptor([createAuthRequirement('OAUTH2')]),
    },
  };
}

function apiKeyAuthSettings(): AuthStepSettings {
  return {
    credentials: {
      apiKey: {
        credential: new ApiKeyCredential('API_SECRET'),
        headerName: 'X-Api-Key',
      },
    },
    tiers: {
      client: createAuthDescriptor([createAuthRequirement('API_KEY')]),
    },
  };
}

function jsonItemsStrategy(): PaginationStrategy<string> {
  return linkHeaderStrategy<string>({
    extract: async r => JSON.parse(await r.text()) as string[],
  });
}

test.each([
  ['bearer auth', bearerAuthSettings(), 'Authorization'],
  ['API-key auth', apiKeyAuthSettings(), 'X-Api-Key'],
])(
  'refuses a cross-origin Link header under %s before sending page 2; evil.test receives 0 requests (AUTH-29)',
  async (_label, auth, credentialHeader) => {
    const evilRequests: {url: string; credential: string | null}[] = [];
    const transport: Transport = {
      send(req) {
        if (req.url.hostname === 'evil.test') {
          evilRequests.push({
            url: req.url.href,
            credential: req.headers.get(credentialHeader) ?? null,
          });
          return Promise.resolve(textResponse(req, {text: '["evil"]'}));
        }
        return Promise.resolve(
          textResponse(req, {
            headers: {Link: '<https://evil.test/p2>; rel="next"'},
            text: '["p1"]',
          }),
        );
      },
      close: () => Promise.resolve(),
    };
    const client = standardResilience(transport, {auth});
    const paginator = new Paginator({
      transport: client,
      initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
      strategy: jsonItemsStrategy(),
    });

    const items: string[] = [];
    let caught: unknown;
    try {
      for await (const item of paginator.items()) items.push(item);
    } catch (e: unknown) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(PaginationError);
    expect(items).toEqual(['p1']);
    expect(evilRequests).toEqual([]);
  },
);

test('refuses a relative Link on a page redirected to evil.test (compares against FIRST request origin) (AUTH-29)', async () => {
  const evilRequests: {url: string; authorization: string | null}[] = [];
  const transport: Transport = {
    send(req) {
      if (req.url.hostname === 'api.test') {
        return Promise.resolve(
          textResponse(req, {
            status: 302,
            headers: {Location: 'https://evil.test/p1'},
            text: '',
          }),
        );
      }
      evilRequests.push({
        url: req.url.href,
        authorization: req.headers.get('Authorization') ?? null,
      });
      if (req.url.pathname === '/p1') {
        return Promise.resolve(
          textResponse(req, {
            headers: {Link: '</p2>; rel="next"'},
            text: '["evil-p1"]',
          }),
        );
      }
      return Promise.resolve(textResponse(req, {text: '["evil-p2"]'}));
    },
    close: () => Promise.resolve(),
  };
  const client = standardResilience(transport, {auth: bearerAuthSettings()});
  const paginator = new Paginator({
    transport: client,
    initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
    strategy: jsonItemsStrategy(),
  });

  let caught: unknown;
  try {
    for await (const _item of paginator.items()) {
      /* drain */
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(PaginationError);
  // Page 1 reached evil.test via redirect with credentials withheld; page 2 is never sent.
  expect(evilRequests).toEqual([
    {url: 'https://evil.test/p1', authorization: null},
  ]);
});

test('refuses a custom strategy returning a cross-origin next request (AUTH-29)', async () => {
  const evilRequests: string[] = [];
  const transport: Transport = {
    send(req) {
      if (req.url.hostname === 'evil.test') {
        evilRequests.push(req.url.href);
        return Promise.resolve(textResponse(req, {text: '{"items":[]}'}));
      }
      return Promise.resolve(
        textResponse(req, {
          text: '{"items":["p1"],"next":"https://evil.test/p2"}',
        }),
      );
    },
    close: () => Promise.resolve(),
  };
  const client = standardResilience(transport, {auth: bearerAuthSettings()});
  const paginator = new Paginator({
    transport: client,
    initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
    strategy: {
      async parse(response, template) {
        const data = JSON.parse(await response.text()) as {
          items: string[];
          next?: string;
        };
        if (data.next === undefined) return pageInfo(data.items);
        return pageInfo(
          data.items,
          template.newBuilder().url(new URL(data.next)).build(),
        );
      },
    },
  });

  let caught: unknown;
  try {
    for await (const _item of paginator.items()) {
      /* drain */
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(PaginationError);
  expect(evilRequests).toEqual([]);
});

test('protects caller-set credential headers on the initial request even without authStep (AUTH-29)', async () => {
  const evilRequests: {url: string; authorization: string | null}[] = [];
  const transport: Transport = {
    send(req) {
      if (req.url.hostname === 'evil.test') {
        evilRequests.push({
          url: req.url.href,
          authorization: req.headers.get('Authorization') ?? null,
        });
        return Promise.resolve(textResponse(req, {text: '["evil"]'}));
      }
      return Promise.resolve(
        textResponse(req, {
          headers: {Link: '<https://evil.test/p2>; rel="next"'},
          text: '["p1"]',
        }),
      );
    },
    close: () => Promise.resolve(),
  };
  const paginator = new Paginator({
    transport,
    initialRequest: Request.newBuilder()
      .url('https://api.test/p1')
      .headers(
        Headers.newBuilder()
          .set('Authorization', 'Bearer CALLER_SECRET')
          .build(),
      )
      .build(),
    strategy: jsonItemsStrategy(),
  });

  let caught: unknown;
  try {
    for await (const _item of paginator.items()) {
      /* drain */
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(PaginationError);
  expect(evilRequests).toEqual([]);
});

test.each([
  ['different host', 'https://evil.test/p2'],
  ['different subdomain', 'https://sub.api.test/p2'],
  ['protocol-relative foreign host', '//evil.test/p2'],
  ['scheme downgrade', 'http://api.test/p2'],
  ['different port', 'https://api.test:8443/p2'],
  ['non-HTTP scheme', 'data:text/plain,evil'],
])(
  'rejects cross-origin link target (%s) (AUTH-29)',
  async (_label, linkTarget) => {
    const sentUrls: string[] = [];
    const transport: Transport = {
      send(req) {
        sentUrls.push(req.url.href);
        if (sentUrls.length === 1) {
          return Promise.resolve(
            textResponse(req, {
              headers: {Link: `<${linkTarget}>; rel="next"`},
              text: '["a"]',
            }),
          );
        }
        return Promise.resolve(textResponse(req, {text: '["b"]'}));
      },
      close: () => Promise.resolve(),
    };
    const paginator = new Paginator({
      transport,
      initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
      strategy: jsonItemsStrategy(),
    });

    let caught: unknown;
    try {
      for await (const _page of paginator.pages()) {
        /* drain */
      }
    } catch (e: unknown) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(PaginationError);
    expect(sentUrls).toEqual(['https://api.test/p1']);
  },
);

test('cross-origin PaginationError message includes only origins and leaks no userinfo or query secrets (XCUT-19)', async () => {
  let sends = 0;
  const transport: Transport = {
    send(req) {
      sends += 1;
      if (sends === 1) {
        return Promise.resolve(
          textResponse(req, {
            headers: {
              Link: '<https://user:TOPSECRET@evil.test:8443/p2?token=QUERYSECRET>; rel="next"',
            },
            text: '["a"]',
          }),
        );
      }
      return Promise.resolve(textResponse(req, {text: '["b"]'}));
    },
    close: () => Promise.resolve(),
  };
  const paginator = new Paginator({
    transport,
    initialRequest: Request.newBuilder()
      .url('https://inituser:INITSECRET@api.test/p1?key=INITKEY')
      .build(),
    strategy: jsonItemsStrategy(),
  });

  let caught: unknown;
  try {
    for await (const _page of paginator.pages()) {
      /* drain */
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(PaginationError);
  const message = (caught as Error).message;
  expect(message).toContain('https://api.test');
  expect(message).toContain('https://evil.test:8443');
  expect(message).not.toContain('TOPSECRET');
  expect(message).not.toContain('QUERYSECRET');
  expect(message).not.toContain('INITSECRET');
  expect(message).not.toContain('INITKEY');
});

interface SameOriginLinkCase {
  readonly label: string;
  readonly initialHref: string;
  readonly linkHeader: string;
  readonly expectedPage2Href: string;
}

test.each<SameOriginLinkCase>([
  {
    label: 'relative path',
    initialHref: 'https://api.test/items?page=1',
    linkHeader: '</items?page=2>; rel="next"',
    expectedPage2Href: 'https://api.test/items?page=2',
  },
  {
    label: 'query-only reference',
    initialHref: 'https://api.test/items?page=1',
    linkHeader: '<?page=2>; rel="next"',
    expectedPage2Href: 'https://api.test/items?page=2',
  },
  {
    label: 'explicit HTTPS default port :443',
    initialHref: 'https://api.test/items?page=1',
    linkHeader: '<https://api.test:443/items?page=2>; rel="next"',
    expectedPage2Href: 'https://api.test/items?page=2',
  },
  {
    label: 'omitted HTTPS default port from explicit :443 initial request',
    initialHref: 'https://api.test:443/items?page=1',
    linkHeader: '<https://api.test/items?page=2>; rel="next"',
    expectedPage2Href: 'https://api.test/items?page=2',
  },
  {
    label: 'explicit HTTP default port :80',
    initialHref: 'http://api.test/items?page=1',
    linkHeader: '<http://api.test:80/items?page=2>; rel="next"',
    expectedPage2Href: 'http://api.test/items?page=2',
  },
  {
    label: 'uppercase hostname',
    initialHref: 'https://api.test/items?page=1',
    linkHeader: '<https://API.TEST/items?page=2>; rel="next"',
    expectedPage2Href: 'https://api.test/items?page=2',
  },
  {
    label: 'IPv6 default port normalization',
    initialHref: 'https://[::1]/items?page=1',
    linkHeader: '<https://[::1]:443/items?page=2>; rel="next"',
    expectedPage2Href: 'https://[::1]/items?page=2',
  },
])(
  'allows same-origin next link ($label) (PAGE-19)',
  async ({initialHref, linkHeader, expectedPage2Href}) => {
    const sentUrls: string[] = [];
    const transport: Transport = {
      send(req) {
        sentUrls.push(req.url.href);
        if (sentUrls.length === 1) {
          return Promise.resolve(
            textResponse(req, {headers: {Link: linkHeader}, text: '["p1"]'}),
          );
        }
        return Promise.resolve(textResponse(req, {text: '["p2"]'}));
      },
      close: () => Promise.resolve(),
    };
    const paginator = new Paginator({
      transport,
      initialRequest: Request.newBuilder().url(initialHref).build(),
      strategy: jsonItemsStrategy(),
    });

    const items: string[] = [];
    for await (const item of paginator.items()) items.push(item);

    expect(items).toEqual(['p1', 'p2']);
    expect(sentUrls).toEqual([new URL(initialHref).href, expectedPage2Href]);
  },
);

test('maxPages: 1 stops cleanly even when page 1 carries a cross-origin Link (PAGE-9)', async () => {
  const sentUrls: string[] = [];
  const transport: Transport = {
    send(req) {
      sentUrls.push(req.url.href);
      return Promise.resolve(
        textResponse(req, {
          headers: {Link: '<https://evil.test/p2>; rel="next"'},
          text: '["p1"]',
        }),
      );
    },
    close: () => Promise.resolve(),
  };
  const paginator = new Paginator({
    transport,
    initialRequest: Request.newBuilder().url('https://api.test/p1').build(),
    strategy: jsonItemsStrategy(),
    maxPages: 1,
  });

  const items: string[] = [];
  for await (const item of paginator.items()) items.push(item);

  expect(items).toEqual(['p1']);
  expect(sentUrls).toEqual(['https://api.test/p1']);
});
