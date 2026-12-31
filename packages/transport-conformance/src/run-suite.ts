// SPDX-License-Identifier: MIT
// packages/transport-conformance/src/run-suite.ts
// The single TRANSPORT-N conformance suite, run once per transport package so the two adapters cannot
// drift. Exercises: TRANSPORT-1..9, TRANSPORT-11..17, TRANSPORT-20..21, TRANSPORT-23..29, BODY-13,
// BODY-35 (known Content-Length preserved on streamed bodies and enforced against written bytes),
// RETRY-2 (a permanent misconfiguration is outside the retryable IoError tree),
// HTTP-35 (a transport-wide default timeout outside AbortSignal.timeout()'s range is refused at the
// factory),
// SEAM-12, SEAM-16, SEAM-30, NFR-15, and AUTH-12/AUTH-25 to the extent a transport is
// answerable for them (the repeated-challenge-header row). TRANSPORT-10..13's SHARED half -- the one
// outbound header pass both adapters call -- is asserted at its source in
// @dexpace/transport-shared; the rows here cover what each adapter decides for itself, which since
// audit #67 / #81 includes TRANSPORT-11/12's per-header degrade, because the two adapters had four
// different answers for the same model-valid header and only a shared row could say so.
// TRANSPORT-18's collapse is a Deviation Ledger row, as is TRANSPORT-28's zero-copy SHOULD, whose two
// MUSTs the file-body rows do assert; TRANSPORT-30's
// full proxy-challenge flow is transport-undici's challenge-handler.test.ts, and only its
// unsupported-type refusal is a row here. TRANSPORT-22 is NOT driven from here --
// forcing an adaptation throw needs a per-transport hook into the native response, so each adapter
// asserts it against its own (transport-fetch's fetch-transport.test.ts:123, transport-undici's
// undici-transport.test.ts:615). TRANSPORT-9's producer-failure race is not driven from here
// either, and for the same reason: proving that a native call still pending when the producer fails
// is CANCELLED needs the signal the adapter handed it, which only an instrumented native client can
// show -- a `FetchLike` in transport-fetch's suite and a bring-your-own `Dispatcher` in
// transport-undici's, each with a call that resolves after the producer has already lost the race.
import {mkdtemp, rm, truncate, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {
  byteArrayBody,
  EndOfStreamError,
  getBuildInfo,
  getGlobalLogger,
  Headers,
  isIoError,
  Request,
  RequestOptions,
  setGlobalLogger,
  streamBody,
  type Body,
  type Logger,
  type Transport,
} from '@dexpace/core';
import {
  fileBodyFixture,
  FIXED_LENGTH_BODY,
  NOT_MODIFIED_ETAG,
  REPEATED_CHALLENGES,
  startFixtureServer,
  type TestServer,
} from './fixtures.js';

/**
 * A proxy configuration the transport under test cannot honour, so TRANSPORT-30's
 * "discoverable rather than silently misbehaving" clause has something to be asserted against.
 *
 * Supplied by the adapter because only the adapter knows which of `ProxyType`'s values its native
 * client refuses — `@dexpace/core` resolves `socks4`/`socks5` from `ALL_PROXY` (CFG-22) and neither
 * shipped transport can carry either.
 */
export interface UnsupportedProxy {
  /** The `ProxyOptions.type` the native client cannot honour; the refusal must name it. */
  readonly type: string;
  /** Builds a transport configured with that type. Expected to throw rather than return one. */
  build(): Transport;
}

/**
 * The clauses `docs/product-spec/17-transport-adapter-conformance-contract.md` scopes to only one
 * reference transport, plus the one drop-set entry that legitimately differs between the two.
 */
export interface TransportCapabilities {
  /** TRANSPORT-8: the transport has an internal-cancel path distinct from a caller abort. */
  readonly supportsInternalCancel: boolean;
  /**
   * TRANSPORT-30: the transport can be configured with a proxy at all. The proxy behaviour itself is
   * asserted in `transport-undici`'s own tests, because only that package can construct one.
   */
  readonly supportsProxy: boolean;
  /** TRANSPORT-11: whether `Connection` is in this transport's outbound drop set. */
  readonly dropsConnectionHeader: boolean;
  /**
   * TRANSPORT-30: a proxy type this transport's configuration can express and its native client
   * cannot honour. Omit it when the transport takes no proxy at all, or honours every type it can
   * be handed — the row then asserts that omission is the truth rather than skipping.
   */
  readonly unsupportedProxy?: UnsupportedProxy;
  /**
   * HTTP-35: builds a transport whose transport-wide default timeout is `value`.
   *
   * Required, not a capability flag, because §17 assumes every transport has one — TRANSPORT-5 is
   * written as "a per-call override … overriding the configured default for that call only". The
   * rows hand it values `AbortSignal.timeout()` cannot take and expect the factory to refuse them,
   * because a default nobody checked is the last path by which such a value reaches a deadline
   * (`RequestOptions.timeoutMs` has been checked at its setter since audit #67 / #76).
   *
   * Typed `number` on purpose: `0`, `-1`, `1.5`, `2**32` and `NaN` are all legitimately `number`,
   * so the row needs no cast to express what it is testing.
   */
  buildWithDefaultTimeoutMs(value: number): Transport;
}

/** What every row below needs: a transport factory, the live fixture origin, and the capability flags. */
interface SuiteContext {
  readonly makeTransport: () => Transport;
  readonly capabilities: TransportCapabilities;
  /** Resolves a fixture path against the server started in `beforeAll`; read lazily, at run time. */
  url(path: string): string;
  /**
   * The same fixture, on a second origin, for rows that deliberately leave a connection unusable.
   *
   * A row that makes the server answer before draining the request body strands the remainder of
   * that body in the socket. Whether the client then reuses it is the client's business, and a
   * client that gets it wrong does not fail *here* -- it fails in whichever later row is handed the
   * poisoned connection, which is a debugging problem of a different order. Bun 1.3.14 gets it
   * wrong: it serves the resulting `400` from its pool, so `a per-call timeout is retryable` saw a
   * 1ms resolve some thirty rows downstream. Neither `connection: close` nor destroying the socket
   * server-side prevents it -- verified -- because the decision is entirely the client's.
   *
   * A separate origin is therefore the only thing this suite controls that contains the blast
   * radius. Pathological rows get their own pool; every other row keeps the shared one.
   */
  isolatedUrl(path: string): string;
}

/**
 * Awaits `pending` and hands back its rejection reason.
 *
 * Deliberately not `expect(pending).rejects.…`: that form is typed `void` here, so a row that has to
 * assert something *after* the rejection (a `close()` that must not stall, say) would race its own
 * assertion. This settles first, then asserts.
 */
/** How long the post-delivery producer stalls before failing; long enough to outlive `send`. */
const POST_DELIVERY_MS = 150;

async function rejection(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error('expected the send to reject, but it resolved');
}

/** Creates a transport, runs `body` against it, and closes it on every exit path. */
async function withTransport<T>(
  make: () => Transport,
  body: (transport: Transport) => Promise<T>,
): Promise<T> {
  const transport = make();
  try {
    return await body(transport);
  } finally {
    await transport.close();
  }
}

/**
 * Runs `body` with a capturing global logger installed and returns every `header` field the
 * drop log emitted, lower-cased. Restores the previous logger on every exit path.
 */
async function captureDroppedHeaders(
  body: () => Promise<void>,
): Promise<string[]> {
  const dropped: string[] = [];
  const previous: Logger = getGlobalLogger();
  const capturing: Logger = {
    atLevel: () => {
      let name: string | undefined;
      const entry = {
        field: (key: string, value: unknown) => {
          if (key === 'header') name = String(value);
          return entry;
        },
        event: () => entry,
        cause: () => entry,
        emit: () => {
          if (name !== undefined) dropped.push(name.toLowerCase());
        },
      };
      return entry;
    },
    withContext: () => capturing,
  };
  setGlobalLogger(capturing);
  try {
    await body();
  } finally {
    setGlobalLogger(previous);
  }
  return dropped;
}

async function readEchoedHeaders(
  transport: Transport,
  request: Request,
): Promise<Record<string, string>> {
  const response = await transport.send(request);
  return JSON.parse(await response.text()) as Record<string, string>;
}

function registerDispatchRows(ctx: SuiteContext): void {
  describe('TRANSPORT-1/2/21/23: dispatch, pipeline authority, null-safety', () => {
    test('a 302 is returned raw, never followed by the native client', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url(ctx.url('/redirect')).build();
        const response = await transport.send(request);
        expect(response.status.code).toBe(302);
        expect(response.headers.get('location')).toBe('/echo-headers');
        await response.close();
      });
    });

    test('a failure is delivered through the promise, never a synchronous throw', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url('http://127.0.0.1:1').build();
        // Reaching the next line at all is the assertion: a synchronous throw would abort the test
        // here rather than surface through the promise (TRANSPORT-21).
        const pending = transport.send(request);
        expect(pending).toBeInstanceOf(Promise);
        expect(await rejection(pending)).toBeDefined();
      });
    });

    test('a success never resolves to a null or undefined response', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .url(ctx.url('/echo-headers'))
          .build();
        const response = await transport.send(request);
        expect(response).toBeDefined();
        expect(response.request.url.href).toBe(ctx.url('/echo-headers'));
        await response.close();
      });
    });
  });
}

function registerStatusRows(ctx: SuiteContext): void {
  describe('TRANSPORT-24/26/27: status fidelity and inbound downgrades', () => {
    test('a vendor 520 is surfaced faithfully with a readable body', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .url(ctx.url('/vendor-status'))
          .build();
        const response = await transport.send(request);
        expect(response.status.code).toBe(520);
        expect(await response.text()).toBe('vendor status body');
      });
    });

    test('a body-less POST dispatches with a zero-length body, not a throw', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .method('POST')
          .url(ctx.url('/echo-headers'))
          .build();
        const echoed = await readEchoedHeaders(transport, request);
        // TRANSPORT-26: the zero-length substitution is observable as the framing the client
        // computed, not as a rejected send.
        expect(echoed['content-length']).toBe('0');
      });
    });

    test('an unparseable Content-Type downgrades the response rather than failing it', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .url(ctx.url('/malformed-content-type'))
          .build();
        const response = await transport.send(request);
        expect(response.status.code).toBe(200);
        expect(response.headers.get('content-type')).toBe('not-a-media-type');
        expect(await response.text()).toBe('body');
      });
    });
  });
}

function registerBodyRows(ctx: SuiteContext): void {
  describe('TRANSPORT-17/19/25: request bodies written once, response bodies streamed lazily', () => {
    test('a single-use body is written exactly once and its bytes reach the wire', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        let writeCount = 0;
        const payload = new TextEncoder().encode('payload');
        // Built from scratch rather than monkey-patching stringBody: every core model is frozen
        // (HTTP-1), and a replayable body would not exercise the single-use path at all.
        const body: Body = {
          kind: 'stream',
          mediaType: 'text/plain',
          contentLength: payload.byteLength,
          replayable: false,
          async writeTo(sink) {
            writeCount += 1;
            const writer = sink.getWriter();
            await writer.write(payload);
            await writer.close();
          },
        };
        const request = Request.newBuilder()
          .method('POST')
          .url(ctx.url('/echo-body'))
          .body(body)
          .build();
        const response = await transport.send(request);
        expect(await response.text()).toBe('payload');
        expect(writeCount).toBe(1);
      });
    });

    test('the response body streams on demand rather than arriving pre-buffered', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url(ctx.url('/drip')).build();
        const response = await transport.send(request);
        const stream = response.body;
        if (stream === null) throw new Error('the response carried no body');
        expect(stream).toBeInstanceOf(ReadableStream);
        const reader = stream.getReader();
        const first = await reader.read();
        // The fixture drips for ~1s; a first chunk in hand while the stream is still open is the
        // observable form of "not pre-buffered" (SEAM-11, TRANSPORT-25).
        expect(first.done).toBe(false);
        reader.releaseLock();
        await response.close();
      });
    });

    test('closing without reading releases the connection, idempotently', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url(ctx.url('/drip')).build();
        const response = await transport.send(request);
        await response.close();
        // Reaching the next line proves close() is idempotent: a second close that threw or hung
        // would fail or time out the row (BODY-15).
        await response.close();
      });
    });
  });
}

function registerProducerRows(ctx: SuiteContext): void {
  describe('TRANSPORT-19: an abandoned or failed request-body producer', () => {
    test('a producer that fails after delivery does not escape as an unhandled rejection', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        // The fixture answers 413 without draining, so `send` resolves while `writeTo` is still
        // parked. The producer then fails with nobody left awaiting it -- and a transport that does
        // not keep a handler on the producer's settlement lets that rejection reach the runtime's
        // default `unhandledRejection` policy, which terminates the process (TRANSPORT-19, SEAM-30).
        // Both `bun test` and `node --test` fail a test that leaks one, so this row needs no
        // process-level listener of its own to be the assertion.
        const body: Body = {
          kind: 'stream',
          mediaType: 'application/octet-stream',
          contentLength: -1,
          replayable: false,
          async writeTo(sink) {
            const writer = sink.getWriter();
            await writer.write(new Uint8Array(1024));
            await new Promise(resolve => setTimeout(resolve, POST_DELIVERY_MS));
            throw new Error('producer failed after the response was delivered');
          },
        };
        const request = Request.newBuilder()
          .method('POST')
          // Quarantined: this row is the one that strands a request body mid-socket.
          .url(ctx.isolatedUrl('/early-response'))
          .body(body)
          .build();
        const response = await transport.send(request);
        expect(response.status.code).toBe(413);
        await response.close();
        // Outlives the producer, so the rejection has actually happened by the time the row ends.
        await new Promise(resolve => setTimeout(resolve, POST_DELIVERY_MS * 3));
      });
    });
  });
}

/**
 * A scheme every runtime under test refuses and `@dexpace/core` accepts.
 *
 * `Request` validates a URL by handing it to WHATWG `URL`, which parses `ftp:` perfectly well and
 * gives it a real origin — so an `ftp://` request reaches the native client, which refuses it.
 * `foo://` would be refused too, but its `origin` is the string `"null"`, which changes what undici
 * is even asked; `ftp:` keeps the two adapters answering the same question.
 */
const UNSUPPORTED_SCHEME_URL = 'ftp://example.com/anything';

function registerPermanentFailureRows(ctx: SuiteContext): void {
  describe('TRANSPORT-20, RETRY-2: a permanent misconfiguration is not a retryable failure', () => {
    test('an unsupported URL scheme fails outside the IoError tree', async () => {
      // The two adapters answered this oppositely until audit #67 / #82. undici's dispatcher
      // rejects `ftp://` with `UND_ERR_INVALID_ARG`, which `transport-undici` already mapped to a
      // TypeError; `fetch` rejects with a TypeError whose shape depends on the runtime -- Node's
      // undici-backed one says `fetch failed` with an `unknown scheme` cause, Bun 1.3.14 says
      // `protocol must be http:, https: or s3:` with `code: ERR_INVALID_ARG_VALUE` -- and
      // `transport-fetch` classified all of it as the RETRYABLE TransportFailureError.
      //
      // `classify.ts` returns true for every IoError, so that verdict spends the caller's entire
      // retry budget re-proving a URL no retry can fix. `isIoError(e) === false` is the assertion
      // because it is exactly what the retry engine asks.
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .url(UNSUPPORTED_SCHEME_URL)
          .build();
        const error = await rejection(transport.send(request));
        expect(isIoError(error)).toBe(false);
        expect(error).toBeInstanceOf(TypeError);
      });
    });
  });
}

function registerFailureRows(ctx: SuiteContext): void {
  describe('TRANSPORT-4/5/6/20: failure classification and per-call timeouts', () => {
    test('a dead port surfaces the retryable TransportFailureError', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url('http://127.0.0.1:1').build();
        expect(await rejection(transport.send(request))).toMatchObject({
          name: 'TransportFailureError',
        });
      });
    });

    test('a per-call timeout is retryable, not a cancellation', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url(ctx.url('/slow')).build();
        const options = RequestOptions.newBuilder().timeoutMs(50).build();
        expect(await rejection(transport.send(request, options))).toMatchObject(
          {name: 'TransportFailureError'},
        );
      });
    });

    test('two concurrent calls are each bounded by their own timeout', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const slow = (): Request =>
          Request.newBuilder().url(ctx.url('/slow')).build();
        const started = Date.now();
        // TRANSPORT-5: the per-call override applies to that call only, and neither call waits on
        // the other. Both are awaited, so the transport closes with nothing still in flight.
        const brief = rejection(
          transport.send(
            slow(),
            RequestOptions.newBuilder().timeoutMs(60).build(),
          ),
        );
        const patient = rejection(
          transport.send(
            slow(),
            RequestOptions.newBuilder().timeoutMs(1_200).build(),
          ),
        );
        expect(await brief).toMatchObject({name: 'TransportFailureError'});
        // The short call cannot have been extended to the long call's deadline.
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(await patient).toMatchObject({name: 'TransportFailureError'});
      });
    });

    test('a sub-resolution 1ms timeout still times out rather than hanging', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder().url(ctx.url('/slow')).build();
        const options = RequestOptions.newBuilder().timeoutMs(1).build();
        expect(await rejection(transport.send(request, options))).toMatchObject(
          {name: 'TransportFailureError'},
        );
      });
    });
  });
}

function registerCancellationRows(ctx: SuiteContext): void {
  describe('TRANSPORT-3/7/9: cancellation is terminal, and orphans are released', () => {
    test('aborting mid-request yields a terminal CancellationError', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const controller = new AbortController();
        const request = Request.newBuilder().url(ctx.url('/slow')).build();
        const pending = transport.send(request, undefined, controller.signal);
        setTimeout(() => {
          controller.abort();
        }, 20);
        expect(await rejection(pending)).toMatchObject({
          name: 'CancellationError',
        });
      });
    });

    test('a cancelled exchange leaves no handle that stalls close()', async () => {
      const transport = ctx.makeTransport();
      const controller = new AbortController();
      const request = Request.newBuilder().url(ctx.url('/slow')).build();
      const pending = transport.send(request, undefined, controller.signal);
      setTimeout(() => {
        controller.abort();
      }, 20);
      expect(await rejection(pending)).toBeDefined();
      // A dangling handle would stall this close() until the row times out.
      await transport.close();
    });

    test('an abort after the response was delivered does not close its body (SEAM-16)', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const controller = new AbortController();
        const request = Request.newBuilder()
          .url(ctx.url('/vendor-status'))
          .build();
        const response = await transport.send(
          request,
          undefined,
          controller.signal,
        );
        controller.abort();
        // The caller owns the delivered body even when the signal fires afterwards; a transport that
        // wired an unconditional abort listener would truncate this read.
        expect(await response.text()).toBe('vendor status body');
      });
    });

    test('a timeout while headers are still pending releases the connection (SEAM-30)', async () => {
      const transport = ctx.makeTransport();
      const request = Request.newBuilder().url(ctx.url('/slow')).build();
      const options = RequestOptions.newBuilder().timeoutMs(50).build();
      expect(await rejection(transport.send(request, options))).toMatchObject({
        name: 'TransportFailureError',
      });
      await transport.close();
    });
  });
}

function registerLifecycleRows(ctx: SuiteContext): void {
  describe('TRANSPORT-15/16/29, SEAM-12: lifecycle and concurrency', () => {
    test('close is idempotent', async () => {
      const transport = ctx.makeTransport();
      await transport.close();
      // A second close that threw or hung would fail or time out the row (TRANSPORT-16).
      await transport.close();
    });

    test('many concurrent sends each resolve to their own response', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const responses = await Promise.all(
          Array.from({length: 20}, (_unused, index) =>
            transport.send(
              Request.newBuilder()
                .url(ctx.url('/echo-headers'))
                .headers(
                  Headers.newBuilder().set('X-Call', String(index)).build(),
                )
                .build(),
            ),
          ),
        );
        const seen = await Promise.all(
          responses.map(async response => {
            const echoed = JSON.parse(await response.text()) as Record<
              string,
              string
            >;
            return echoed['x-call'];
          }),
        );
        // Per-request state confined to the promise graph: 20 distinct values, no interleaving.
        expect(new Set(seen).size).toBe(20);
      });
    });
  });
}

function registerHeaderRows(ctx: SuiteContext): void {
  describe('TRANSPORT-10/11, NFR-15: the outbound header pass', () => {
    test('a caller-supplied Content-Length never reaches the wire (framing is the client’s)', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .method('POST')
          .url(ctx.url('/echo-headers'))
          .headers(Headers.newBuilder().set('Content-Length', '999').build())
          .body({
            kind: 'byte-array',
            mediaType: 'text/plain',
            contentLength: 5,
            replayable: true,
            async writeTo(sink) {
              const writer = sink.getWriter();
              await writer.write(new TextEncoder().encode('hello'));
              await writer.close();
            },
          })
          .build();
        const echoed = await readEchoedHeaders(transport, request);
        expect(echoed['content-length']).not.toBe('999');
      });
    });

    test('a body-derived Content-Type is stamped when the caller set none', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const request = Request.newBuilder()
          .method('POST')
          .url(ctx.url('/echo-headers'))
          .body({
            kind: 'byte-array',
            mediaType: 'application/x-conformance',
            contentLength: 2,
            replayable: true,
            async writeTo(sink) {
              const writer = sink.getWriter();
              await writer.write(new Uint8Array([1, 2]));
              await writer.close();
            },
          })
          .build();
        const echoed = await readEchoedHeaders(transport, request);
        expect(echoed['content-type']).toBe('application/x-conformance');
      });
    });

    test('a stamped User-Agent survives the drop pass unmangled', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const identity = getBuildInfo().identityTokens.join(' ');
        const request = Request.newBuilder()
          .url(ctx.url('/echo-headers'))
          .headers(Headers.newBuilder().set('User-Agent', identity).build())
          .build();
        const echoed = await readEchoedHeaders(transport, request);
        expect(echoed['user-agent']).toBe(identity);
      });
    });
  });
}

/**
 * Headers every model layer in this SDK accepts and at least one shipped native client refuses
 * outright, paired with the value that provokes the refusal.
 *
 * `expect`, `keep-alive` and `upgrade` are `undici`'s three unconditional rejections
 * (`lib/core/request.js:398,409` in 6.28.0 — `InvalidArgumentError` for the first two,
 * `NotSupportedError` for `expect`), and Node's global `fetch` is undici-backed, so both adapters
 * meet them. `X Custom` is the non-token name: `@dexpace/core` admits any printable ASCII byte in
 * a header name (`http/ascii-validation.ts:29-33`), while both native layers require RFC 9110
 * `token`.
 *
 * TRANSPORT-12 is what makes these one table rather than four transport-specific quirks: whatever
 * the native client refuses, the transport drops *that header only* and still dispatches.
 */
const NATIVE_REJECTED_HEADERS: readonly (readonly [string, string])[] = [
  ['Expect', '100-continue'],
  ['Keep-Alive', 'timeout=5'],
  ['Upgrade', 'websocket'],
  ['X Custom', 'model-valid, non-token'],
];

function registerNativeRejectionRows(ctx: SuiteContext): void {
  describe('TRANSPORT-11/12/13: a header the native client refuses degrades to a logged drop', () => {
    for (const [name, value] of NATIVE_REJECTED_HEADERS) {
      test(`${name} is dropped and logged, and the rest of the request still dispatches`, async () => {
        let echoed: Record<string, string> = {};
        const dropped = await captureDroppedHeaders(async () => {
          await withTransport(ctx.makeTransport, async transport => {
            const request = Request.newBuilder()
              .url(ctx.url('/echo-headers'))
              .headers(
                Headers.newBuilder()
                  .set(name, value)
                  .set('X-Pass-Through', 'survives')
                  .build(),
              )
              .build();
            echoed = await readEchoedHeaders(transport, request);
          });
        });
        // The send resolved at all, which is TRANSPORT-12's "the resulting native exception MUST NOT
        // escape the send contract"; the two header assertions are its "the bad header is absent,
        // the normal header present".
        expect(echoed[name.toLowerCase()]).toBeUndefined();
        expect(echoed['x-pass-through']).toBe('survives');
        // TRANSPORT-13: the drop is discoverable by name, never silent.
        expect(dropped).toContain(name.toLowerCase());
      });
    }

    test('a Connection value the native client cannot carry is dropped on both transports', async () => {
      // `Connection` is the one name whose drop set legitimately differs (TRANSPORT-11's own note,
      // and `registerDropSetRows` below), so this row asserts the intersection: `upgrade` is neither
      // `close` nor `keep-alive`, undici rejects it outright (`request.js:466-470` in 6.29.2), and
      // the WHATWG layer forbids the name entirely. Both must drop it, whichever reason applies.
      //
      // Asserted through the log rather than the echo for the same reason `registerDropSetRows`
      // does: both clients set a `Connection` header of their own, so the wire cannot tell a
      // forwarded caller header from the client's.
      const dropped = await captureDroppedHeaders(async () => {
        await withTransport(ctx.makeTransport, async transport => {
          const request = Request.newBuilder()
            .url(ctx.url('/echo-headers'))
            .headers(Headers.newBuilder().set('Connection', 'upgrade').build())
            .build();
          const response = await transport.send(request);
          expect(response.status.code).toBe(200);
          await response.close();
        });
      });
      expect(dropped).toContain('connection');
    });
  });
}

/**
 * The declared length of the truncate-after-stat file body, deliberately **below** both shipped
 * adapters' 1,000,000-byte materialize bound, so this row drives the buffered path.
 *
 * The streamed path is asserted in `tests/node-conformance/transport.test.mjs` instead, and that is
 * not a preference. Bun 1.3.14's `Readable.fromWeb` leaks the abort reason as two or three unhandled
 * rejections when the web readable behind it is aborted mid-pull, which is exactly what a producer
 * failure on the streamed path does; `bun:test` then fails whichever row happens to be running.
 * Isolated to sixteen lines with no SDK code in them, and clean under `node --test` on both
 * transports (measured 2026-09-05, audit #67 / #81). Raising this constant past 1,000,000 will make
 * the row red for that reason and no other.
 */
const TRUNCATED_FILE_BYTES = 64;

/** How far a truncate-after-stat cuts the file back; small enough that no read can be a full one. */
const TRUNCATED_TO_BYTES = 10;

/** The intact file-body fixture's size, and the byte range the ranged row asks for inside it. */
const INTACT_FILE_BYTES = 64;
const INTACT_RANGE = {start: 10, count: 20} as const;

/** Distinguishable bytes, so a misaligned send fails on content and not merely on length. */
function fileFixtureBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = 33 + ((index * 7) % 94);
  }
  return bytes;
}

/** Writes `size` fixture bytes to a fresh temporary file, runs `body`, and removes the directory. */
async function withFixtureFile<T>(
  size: number,
  body: (path: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dexpace-conformance-file-'));
  try {
    const path = join(dir, 'payload.bin');
    await writeFile(path, fileFixtureBytes(size));
    return await body(path);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

/**
 * Every message on `error` and its `cause` chain, joined.
 *
 * BODY-13's transferred-of-total text surfaces at a different depth per path: the streamed path
 * rethrows the producer's own failure as the message, while the buffered path wraps it as a cause
 * under a fixed "request body could not be written". Both satisfy the requirement; asserting on the
 * chain is what lets one row cover both without pinning either transport's wrapper wording.
 */
function messageChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(' <- ');
}

function registerFileBodyRows(ctx: SuiteContext): void {
  describe('TRANSPORT-28, BODY-13: a file body is dispatched through its own writeTo', () => {
    test('an intact ranged file body puts exactly its declared bytes on the wire', async () => {
      await withFixtureFile(INTACT_FILE_BYTES, async path => {
        const writes = {count: 0};
        await withTransport(ctx.makeTransport, async transport => {
          const response = await transport.send(
            Request.newBuilder()
              .method('POST')
              .url(ctx.url('/echo-body'))
              .body(fileBodyFixture(path, {...INTACT_RANGE, writes}))
              .build(),
          );
          // TRANSPORT-28's "assert exactly that byte range reaches the wire".
          expect([...(await response.bytes())]).toEqual([
            ...fileFixtureBytes(INTACT_FILE_BYTES).slice(
              INTACT_RANGE.start,
              INTACT_RANGE.start + INTACT_RANGE.count,
            ),
          ]);
        });
        // TRANSPORT-17's counterpart for a replayable body: a transport that reads `path` itself
        // rather than calling `writeTo` would put the same bytes on the wire and leave this at 0.
        expect(writes.count).toBe(1);
      });
    });

    test('a file body truncated after its length was captured fails the send', async () => {
      await withFixtureFile(TRUNCATED_FILE_BYTES, async path => {
        // The descriptor is built first, exactly as `fileBody()` captures `count` from `stat`, and
        // the file shrinks underneath it afterwards. `content-length` is dropped outbound, so the
        // wire cannot detect this either — BODY-13's check inside `writeTo` is the only thing that
        // can, and a transport that hands the path to its native client never runs it
        // (audit #67 / #81, where undici POSTed the ten surviving bytes and resolved 200).
        const body = fileBodyFixture(path, {count: TRUNCATED_FILE_BYTES});
        await truncate(path, TRUNCATED_TO_BYTES);
        const error = await withTransport(ctx.makeTransport, transport =>
          rejection(
            transport.send(
              Request.newBuilder()
                .method('POST')
                .url(ctx.isolatedUrl('/echo-body'))
                .body(body)
                .build(),
            ),
          ),
        );
        expect(error).toMatchObject({name: 'TransportFailureError'});
        expect(messageChain(error)).toContain(
          `transferred ${String(TRUNCATED_TO_BYTES)} of ${String(TRUNCATED_FILE_BYTES)} bytes`,
        );
      });
    });
  });
}

/**
 * The fixture's challenge list, recovered from however this transport chose to split it.
 *
 * Scoped to `/repeated-challenge` on purpose, and deliberately NOT a general RFC 7235 parser: the two
 * fixture challenges are `Digest`-schemed and carry no comma inside a quoted value, so a split at each
 * `, Digest ` boundary recovers exactly what the server wrote. `@dexpace/core`'s real parser is
 * `@internal` and unreachable from here — the core-side rows for it live in
 * `packages/core/src/auth/auth-step.test.ts`.
 */
function challengeList(values: readonly string[]): readonly string[] {
  return values.join(', ').split(/,\s+(?=Digest )/u);
}

function registerBodylessRows(ctx: SuiteContext): void {
  describe('TRANSPORT-24/25/27: a response that can carry no body reports none', () => {
    // `body === null` is the WHATWG shape and the one `@dexpace/core` already types
    // (`http/response.ts:18`); it is also the only shape a consumer can branch on without reading.
    // Three of the four native combinations disagreed until audit #67 / #82 -- undici's dispatcher
    // always hands back a `BodyReadable`, Node's `fetch` returns `null`, Bun 1.3.14's `fetch`
    // returns a live `ReadableStream` -- so each adapter decides for itself now and these rows are
    // what say so. The alternative, an empty stream on both, makes a consumer read to learn there
    // is nothing there.
    //
    // `reasonPhrase` is `undefined`-or-string on purpose: `fetch` surfaces `statusText` and undici's
    // `ResponseData` has no such field, a divergence recorded beside §10 item 13. Asserting the
    // union is what keeps this row about the body shape.
    test('a 204 carries a null body and no positive length', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const response = await transport.send(
          Request.newBuilder().url(ctx.url('/no-content')).build(),
        );
        expect(response.status.code).toBe(204);
        expect(response.body).toBeNull();
        // Absent on Node's `node:http`, `'0'` on Bun 1.3.14's -- what a transport is answerable for
        // is that it never invented a length for a body that does not exist.
        expect([undefined, '0']).toContain(
          response.headers.get('content-length'),
        );
        expect(['undefined', 'string']).toContain(typeof response.reasonPhrase);
        // Idempotent and non-blocking over a response the transport already released.
        await response.close();
        await response.close();
      });
    });

    test('a 304 carries a null body and still delivers its validator', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const response = await transport.send(
          Request.newBuilder().url(ctx.url('/not-modified')).build(),
        );
        expect(response.status.code).toBe(304);
        expect(response.body).toBeNull();
        // A 304 exists to carry validators; dropping the body must not drop them.
        expect(response.headers.get('etag')).toBe(NOT_MODIFIED_ETAG);
        expect(['undefined', 'string']).toContain(typeof response.reasonPhrase);
        await response.close();
      });
    });

    test('a HEAD carries a null body and keeps the length it advertises', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const response = await transport.send(
          Request.newBuilder()
            .method('HEAD')
            .url(ctx.url('/fixed-length'))
            .build(),
        );
        expect(response.status.code).toBe(200);
        expect(response.body).toBeNull();
        // The header describes the body a GET would have returned and must survive verbatim --
        // this is the one body-less case where a length is meaningful (TRANSPORT-27).
        expect(response.headers.get('content-length')).toBe(
          String(FIXED_LENGTH_BODY.length),
        );
        expect(['undefined', 'string']).toContain(typeof response.reasonPhrase);
        await response.close();
      });
    });

    test('the same resource over GET does carry its body', async () => {
      // The twin of the three rows above: nulling a body-less response must not null an ordinary
      // one, and `/fixed-length` is the same route the HEAD row just read nothing from.
      await withTransport(ctx.makeTransport, async transport => {
        const response = await transport.send(
          Request.newBuilder().url(ctx.url('/fixed-length')).build(),
        );
        expect(response.body).toBeInstanceOf(ReadableStream);
        expect(await response.text()).toBe(FIXED_LENGTH_BODY);
      });
    });
  });
}

function registerInboundHeaderRows(ctx: SuiteContext): void {
  describe('TRANSPORT-14, AUTH-12/AUTH-25: a repeated inbound header keeps every value', () => {
    test('two WWW-Authenticate lines reach the pipeline as the same challenge list', async () => {
      // The two transports split this differently and both are right: WHATWG `Headers` comma-joins
      // every name but `Set-Cookie`, so `@dexpace/transport-fetch` yields ONE `getAll` entry, while
      // undici arrays any repeated header and `@dexpace/transport-undici` yields TWO. RFC 9110 5.3
      // makes the two wire shapes equivalent, so the entry count is not what either adapter is
      // answerable for — the challenge list after the split is, and it must be identical.
      //
      // What this row guards is the loss: before audit #67 / #74 the auth step read
      // `headers.get(...)`, saw only the first line, and left a 401 offering an answerable SHA-256
      // challenge unanswered through undici while the identical offer authenticated through fetch.
      await withTransport(ctx.makeTransport, async transport => {
        const response = await transport.send(
          Request.newBuilder().url(ctx.url('/repeated-challenge')).build(),
        );
        expect(response.status.code).toBe(401);
        expect(
          challengeList(response.headers.getAll('WWW-Authenticate')),
        ).toEqual([...REPEATED_CHALLENGES]);
        await response.close();
      });
    });
  });
}

function registerDropSetRows(ctx: SuiteContext): void {
  describe('TRANSPORT-11/13: the transport-specific drop set', () => {
    test('the Connection header follows this transport’s documented drop set', async () => {
      // Asserted through the drop log, not the echoed request: both clients set a `Connection`
      // header of their own for connection management, so the wire cannot tell a forwarded
      // caller header from the client's own. The log is where the decision is observable
      // (TRANSPORT-11 with TRANSPORT-13).
      const dropped = await captureDroppedHeaders(async () => {
        await withTransport(ctx.makeTransport, async transport => {
          const request = Request.newBuilder()
            .url(ctx.url('/echo-headers'))
            .headers(
              Headers.newBuilder().set('Connection', 'keep-alive').build(),
            )
            .build();
          const response = await transport.send(request);
          await response.close();
        });
      });
      expect(dropped.includes('connection')).toBe(
        ctx.capabilities.dropsConnectionHeader,
      );
    });
  });
}

function registerProxyRefusalRows(ctx: SuiteContext): void {
  describe('TRANSPORT-30: a proxy the native client cannot honour is refused, not attempted', () => {
    test('an unsupported proxy type fails at construction with a typed, naming error', () => {
      const unsupported = ctx.capabilities.unsupportedProxy;
      if (unsupported === undefined) {
        // The row still runs here rather than being skipped, and asserts the only thing left to
        // assert: that there is genuinely no proxy surface to mis-set. `@dexpace/transport-fetch`
        // is this leg — it ships no `proxy` option at all, deliberately (design doc §6), so
        // TRANSPORT-30 has no subject on it and a silent skip would look the same as a gap.
        expect(ctx.capabilities.supportsProxy).toBe(false);
        return;
      }
      let thrown: unknown;
      try {
        // A transport that returns instead of throwing has deferred the failure to the first send,
        // where it arrives as whatever the native client raises — the shape TRANSPORT-30 rules out.
        void unsupported.build();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      // Not an `IoError`: `retry/classify.ts` is an allow-list, so a misconfiguration no retry can
      // fix is non-retryable for free (RETRY-2). An undici `InvalidArgumentError` escaping raw
      // would fail this too, being neither a `TypeError` nor documented.
      expect(isIoError(thrown)).toBe(false);
      // "Discoverable": the message names the type that was refused, not merely that something was.
      expect((thrown as Error).message).toContain(unsupported.type);
    });
  });
}

/**
 * Defaults `AbortSignal.timeout()` refuses. `1.5` and `2**32` are the two Bun 1.3.14 accepts and
 * Node rejects with a `RangeError`, which is what made an unvalidated default a per-runtime
 * behaviour rather than a per-caller error.
 */
const UNHONOURABLE_TIMEOUTS: readonly number[] = [
  0,
  -1,
  1.5,
  2 ** 32,
  Number.NaN,
  Number.POSITIVE_INFINITY,
];

function registerDefaultTimeoutRows(ctx: SuiteContext): void {
  describe('HTTP-35, TRANSPORT-5: an unhonourable default timeout is refused at construction', () => {
    for (const value of UNHONOURABLE_TIMEOUTS) {
      test(`a default of ${String(value)} fails the factory, not the first send`, () => {
        let thrown: unknown;
        try {
          // A transport that returns instead of throwing has deferred the failure to the first
          // send, where it arrives as a raw `RangeError` out of `AbortSignal.timeout()` on Node --
          // or, on Bun, as no failure at all and a deadline nobody asked for.
          void ctx.capabilities.buildWithDefaultTimeoutMs(value);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(TypeError);
        // The same shape every other construction-time refusal in these transports has, and
        // outside the IoError tree for the same reason (RETRY-2).
        expect(isIoError(thrown)).toBe(false);
        // "Discoverable": the message names the value that was refused.
        expect((thrown as Error).message).toContain(String(value));
      });
    }

    test('a default inside the range builds a transport that still sends', async () => {
      // The twin: narrowing the accepted range must not reject a legitimate default. 30s is the
      // shape a caller actually configures, and the send proves the value reached `composeSignal`
      // without tripping it.
      await withTransport(
        () => ctx.capabilities.buildWithDefaultTimeoutMs(30_000),
        async transport => {
          const response = await transport.send(
            Request.newBuilder().url(ctx.url('/echo-headers')).build(),
          );
          expect(response.status.code).toBe(200);
          await response.close();
        },
      );
    });
  });
}

function registerScopedRows(ctx: SuiteContext): void {
  if (ctx.capabilities.supportsInternalCancel) {
    describe('TRANSPORT-8: an internal cancel is told apart from a timeout', () => {
      test('the same slow endpoint yields a terminal cancel and a retryable timeout', async () => {
        await withTransport(ctx.makeTransport, async transport => {
          const request = Request.newBuilder().url(ctx.url('/slow')).build();
          const controller = new AbortController();
          const cancelled = transport.send(
            request,
            undefined,
            controller.signal,
          );
          controller.abort();
          expect(await rejection(cancelled)).toMatchObject({
            name: 'CancellationError',
          });
          const timedOut = transport.send(
            Request.newBuilder().url(ctx.url('/slow')).build(),
            RequestOptions.newBuilder().timeoutMs(30).build(),
          );
          expect(await rejection(timedOut)).toMatchObject({
            name: 'TransportFailureError',
          });
        });
      });
    });
  }

  if (ctx.capabilities.supportsProxy) {
    describe('TRANSPORT-30: proxy-capable, but only when asked', () => {
      test('an unconfigured proxy-capable transport still routes normally', async () => {
        // §17's own conformance line for TRANSPORT-30 ("assert normal requests still route").
        // The regression it guards is a transport that installs a proxy dispatcher unconditionally
        // and tunnels every request through nothing.
        await withTransport(ctx.makeTransport, async transport => {
          const response = await transport.send(
            Request.newBuilder().url(ctx.url('/echo-headers')).build(),
          );
          expect(response.status.code).toBe(200);
          await response.close();
        });
      });
    });
  }
}

interface RequireContentLengthResponse {
  readonly status: number;
  readonly contentLength?: string;
  readonly transferEncoding?: string;
  readonly receivedBytes: number;
}

function readableOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function customMismatchBody(opts: {
  readonly replayable: boolean;
  readonly contentLength: number;
  readonly chunks: readonly Uint8Array[];
}): Body {
  return {
    kind: opts.replayable ? 'byte-array' : 'stream',
    mediaType: 'application/octet-stream',
    contentLength: opts.contentLength,
    replayable: opts.replayable,
    async writeTo(sink) {
      const writer = sink.getWriter();
      for (const chunk of opts.chunks) {
        await writer.write(chunk);
      }
      await writer.close();
    },
  };
}

async function postRequireContentLength(
  transport: Transport,
  request: Request,
): Promise<RequireContentLengthResponse> {
  const response = await transport.send(request);
  expect(response.status.code).toBe(200);
  return JSON.parse(await response.text()) as RequireContentLengthResponse;
}

function registerKnownLengthStreamRows(ctx: SuiteContext): void {
  describe('BODY-35, TRANSPORT-11: known Content-Length on streamed bodies', () => {
    test('a >1 MiB byteArrayBody sends Content-Length instead of chunked', async () => {
      await withTransport(ctx.makeTransport, async transport => {
        const size = 1_000_001;
        const payload = await postRequireContentLength(
          transport,
          Request.newBuilder()
            .method('POST')
            .url(ctx.url('/require-content-length'))
            .body(byteArrayBody(new Uint8Array(size).fill(65)))
            .build(),
        );
        expect(payload.contentLength).toBe(String(size));
        expect(payload.transferEncoding).toBeUndefined();
        expect(payload.receivedBytes).toBe(size);
      });
    });

    test('a >1 MiB file body sends Content-Length instead of chunked', async () => {
      const size = 1_000_001;
      await withFixtureFile(size, async path => {
        await withTransport(ctx.makeTransport, async transport => {
          const payload = await postRequireContentLength(
            transport,
            Request.newBuilder()
              .method('POST')
              .url(ctx.url('/require-content-length'))
              .body(fileBodyFixture(path, {count: size}))
              .build(),
          );
          expect(payload.contentLength).toBe(String(size));
          expect(payload.transferEncoding).toBeUndefined();
          expect(payload.receivedBytes).toBe(size);
        });
      });
    });

    test('a single-use streamBody with declared length (including 0) sends Content-Length', async () => {
      for (const size of [10, 0]) {
        await withTransport(ctx.makeTransport, async transport => {
          const payload = await postRequireContentLength(
            transport,
            Request.newBuilder()
              .method('POST')
              .url(ctx.url('/require-content-length'))
              .body(
                streamBody(
                  readableOf(new Uint8Array(size).fill(66)),
                  'application/octet-stream',
                  size,
                ),
              )
              .build(),
          );
          expect(payload.contentLength).toBe(String(size));
          expect(payload.transferEncoding).toBeUndefined();
          expect(payload.receivedBytes).toBe(size);
        });
      }
    });
  });
}

function registerKnownLengthCallerHeaderRows(ctx: SuiteContext): void {
  describe('BODY-35, TRANSPORT-11: caller Content-Length is dropped before stamping body length', () => {
    test('a caller-supplied bogus Content-Length is dropped and replaced by body.contentLength', async () => {
      const dropped = await captureDroppedHeaders(async () => {
        await withTransport(ctx.makeTransport, async transport => {
          const payload = await postRequireContentLength(
            transport,
            Request.newBuilder()
              .method('POST')
              .url(ctx.url('/require-content-length'))
              .headers(
                Headers.newBuilder().set('Content-Length', '999').build(),
              )
              .body(
                streamBody(
                  readableOf(new Uint8Array(10).fill(67)),
                  'application/octet-stream',
                  10,
                ),
              )
              .build(),
          );
          expect(payload.contentLength).toBe('10');
          expect(payload.transferEncoding).toBeUndefined();
          expect(payload.receivedBytes).toBe(10);
        });
      });
      expect(dropped).toContain('content-length');
    });

    test('an unknown-length streamBody still drops caller Content-Length and streams chunked', async () => {
      const dropped = await captureDroppedHeaders(async () => {
        await withTransport(ctx.makeTransport, async transport => {
          const response = await transport.send(
            Request.newBuilder()
              .method('POST')
              .url(ctx.url('/require-content-length'))
              .headers(
                Headers.newBuilder().set('Content-Length', '999').build(),
              )
              .body(streamBody(readableOf(new Uint8Array(10).fill(68))))
              .build(),
          );
          expect(response.status.code).toBe(411);
          const payload = JSON.parse(
            await response.text(),
          ) as RequireContentLengthResponse;
          expect(payload.contentLength).toBeUndefined();
          expect(payload.receivedBytes).toBe(10);
        });
      });
      expect(dropped).toContain('content-length');
    });
  });
}

function registerKnownLengthRows(ctx: SuiteContext): void {
  registerKnownLengthStreamRows(ctx);
  registerKnownLengthCallerHeaderRows(ctx);
}

function registerLengthMismatchRows(ctx: SuiteContext): void {
  describe('BODY-35: a body whose written bytes disagree with contentLength fails the send', () => {
    const cases: readonly (readonly [
      string,
      boolean,
      number,
      readonly Uint8Array[],
      number,
    ])[] = [
      ['custom replayable short write', true, 10, [new Uint8Array(5)], 5],
      ['custom replayable overrun', true, 10, [new Uint8Array(15)], 15],
      [
        'custom replayable >1 MiB short write',
        true,
        1_000_001,
        [new Uint8Array(1_000_000)],
        1_000_000,
      ],
      ['custom non-replayable short write', false, 10, [new Uint8Array(5)], 5],
      ['custom non-replayable overrun', false, 10, [new Uint8Array(15)], 15],
      [
        'custom non-replayable straddling overrun',
        false,
        10,
        [new Uint8Array(6), new Uint8Array(6)],
        12,
      ],
      [
        'custom non-replayable zero-length overrun',
        false,
        0,
        [new Uint8Array(1)],
        1,
      ],
    ];

    for (const [label, replayable, declared, chunks, delivered] of cases) {
      test(`${label} fails with TransportFailureError carrying EndOfStreamError`, async () => {
        const error = await withTransport(ctx.makeTransport, transport =>
          rejection(
            transport.send(
              Request.newBuilder()
                .method('POST')
                .url(ctx.isolatedUrl('/echo-body'))
                .body(
                  customMismatchBody({
                    replayable,
                    contentLength: declared,
                    chunks,
                  }),
                )
                .build(),
            ),
          ),
        );
        expect(error).toMatchObject({name: 'TransportFailureError'});
        expect((error as Error).cause).toBeInstanceOf(EndOfStreamError);
        expect(messageChain(error)).toContain(
          `delivered ${String(delivered)} of ${String(declared)} bytes`,
        );
      });
    }
  });
}

/**
 * Registers the whole `TRANSPORT-N` conformance suite against one transport factory.
 *
 * @param name - the transport's name, used as the outer `describe` label.
 * @param makeTransport - builds a fresh transport; called once per row and closed by the suite.
 * @param capabilities - the clauses §17 scopes to a subset of transports.
 */
export function runTransportConformanceSuite(
  name: string,
  makeTransport: () => Transport,
  capabilities: TransportCapabilities,
): void {
  describe(`${name} conformance (TRANSPORT-1..30, SEAM-12/16/30, NFR-15)`, () => {
    let server: TestServer;
    let isolated: TestServer;
    beforeAll(async () => {
      server = await startFixtureServer();
      isolated = await startFixtureServer();
    });
    afterAll(async () => {
      await server.close();
      await isolated.close();
    });

    const ctx: SuiteContext = {
      makeTransport,
      capabilities,
      url: path => `${server.url}${path}`,
      isolatedUrl: path => `${isolated.url}${path}`,
    };
    registerDispatchRows(ctx);
    registerStatusRows(ctx);
    registerBodyRows(ctx);
    registerProducerRows(ctx);
    registerFailureRows(ctx);
    registerPermanentFailureRows(ctx);
    registerCancellationRows(ctx);
    registerLifecycleRows(ctx);
    registerHeaderRows(ctx);
    registerKnownLengthRows(ctx);
    registerLengthMismatchRows(ctx);
    registerNativeRejectionRows(ctx);
    registerFileBodyRows(ctx);
    registerBodylessRows(ctx);
    registerInboundHeaderRows(ctx);
    registerDropSetRows(ctx);
    registerProxyRefusalRows(ctx);
    registerDefaultTimeoutRows(ctx);
    registerScopedRows(ctx);
  });
}
