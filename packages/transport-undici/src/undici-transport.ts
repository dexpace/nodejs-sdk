// SPDX-License-Identifier: MIT
// packages/transport-undici/src/undici-transport.ts
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import type {ReadableStream as NodeReadableStream} from 'node:stream/web';
import {
  CancellationError,
  composeSignal,
  DexpaceError,
  isRetryableStatus,
  Protocol,
  Response,
  shouldBypassProxy,
  Status,
  TransportFailureError,
  type Body,
  type ProxyOptions,
  type ProxyType,
  type Request,
  type RequestOptions,
  type Transport,
} from '@dexpace/core';
import {
  abortToSdkError,
  createDropLogger,
  degradeInboundHeaders,
  forkSignal,
  hasNoResponseBody,
  isMaterializable,
  mapOutboundHeaders,
  materializeBody,
  producerFailure,
  pumpBody,
  requireValidDefaultTimeoutMs,
  toDispatchFailure,
  type BodyPump,
  type ForkedSignal,
  type HeaderDropLogging,
} from '@dexpace/transport-shared';
import type {Agent, Dispatcher, ProxyAgent} from 'undici';
import {
  createProxyChallengeReporter,
  warnIfCustomChallengeHandler,
} from './challenge-handler.js';

/**
 * `undici` is loaded through `createRequire`, not a static `import`, because Bun resolves the bare
 * specifier `undici` to its own built-in shim: the shim's `Agent` constructs but has no `request`
 * method, so every dispatch under `bun test` would fail with a `TypeError` instead of reaching the
 * wire. Requiring the real package's entry file by path bypasses that alias and resolves identically
 * under plain Node. The types still come from the static `import type` above, so this stays fully
 * checked. Revisit when Bun's shim implements `Dispatcher.request`, or if undici ever adds an
 * `exports` map that hides `index.js` (this package pins `^6`, which has neither).
 */
const require = createRequire(import.meta.url);
const undici = require('undici/index.js') as typeof import('undici');

/**
 * TRANSPORT-11's outbound drop set for this transport: the three framing headers undici computes
 * itself, plus the three it refuses outright.
 *
 * `expect`, `keep-alive` and `upgrade` are undici's unconditional rejections
 * (`lib/core/request.js:398,409` in 6.28.0 — `InvalidArgumentError` for the first two,
 * `NotSupportedError` for `expect`). Until 2026-09-05 they were absent, so a caller who set any of
 * them got a failed send out of `undiciTransport().send()` where the fetch twin dispatched
 * (audit #67 / #81). TRANSPORT-12 says the header is what gives way, not the request.
 *
 * `connection` is deliberately absent — §17's own note is that an undici-class transport forwards
 * it rather than dropping it. undici carries only `close` and `keep-alive`, so a third value is
 * dropped per-request by {@link isUnsendableHeader} rather than by name here.
 */
const UNDICI_FORBIDDEN_HEADERS: readonly string[] = [
  'content-length',
  'host',
  'transfer-encoding',
  'expect',
  'keep-alive',
  'upgrade',
];

/**
 * The drop set when this transport owns a `ProxyAgent`. `ProxyAgent.dispatch` throws
 * `InvalidArgumentError` on *any* per-request `Proxy-Authorization` — a deliberate undici security
 * fix, not an oversight — so forwarding one turns every proxied send into a hard failure. Dropping
 * it degrades one header instead (TRANSPORT-12) and, because every drop is logged by name, keeps the
 * limitation discoverable rather than silent (TRANSPORT-11/13, TRANSPORT-30).
 */
const UNDICI_PROXIED_FORBIDDEN_HEADERS: readonly string[] = [
  ...UNDICI_FORBIDDEN_HEADERS,
  'proxy-authorization',
];

/** Bodies at or below this declared length are buffered rather than streamed; see the fetch twin. */
const MAX_MATERIALIZED_BODY_BYTES = 1_000_000;

/**
 * Options for {@link undiciTransport}.
 *
 * @public
 */
export interface UndiciTransportOptions {
  /**
   * A bring-your-own `Dispatcher`. It is used as-is and **never** closed by this transport
   * (SEAM-14); supplying it together with `proxy` is a construction-time error.
   */
  readonly dispatcher?: Dispatcher;
  /**
   * Proxy configuration; the transport constructs and owns the resulting `ProxyAgent`.
   *
   * `type` must be `http`. undici's `ProxyAgent` is an HTTP `CONNECT` tunnel, so the `socks4` and
   * `socks5` values `ProxyType` also admits — which core resolves from `ALL_PROXY` — are refused at
   * construction rather than at the first send (TRANSPORT-30).
   */
  readonly proxy?: ProxyOptions;
  /** How dropped header names are logged (TRANSPORT-13); defaults to `'first-per-name'`. */
  readonly headerDropLogging?: HeaderDropLogging;
  /**
   * A timeout applied to every call that supplies no `RequestOptions.timeoutMs` of its own.
   *
   * An integer number of milliseconds in `1 .. 2**32 - 1`, which is `AbortSignal.timeout()`'s
   * range and so the only one any transport can honour; anything else is refused by
   * {@link undiciTransport} rather than by the first send (HTTP-35).
   */
  readonly defaultTimeoutMs?: number;
  /** `Agent` options, used only when no `dispatcher` is supplied. */
  readonly agentOptions?: Agent.Options;
}

/** The dispatcher pair one transport routes over, plus the subset it owns and must close. */
interface DispatcherSet {
  /** Where a non-bypassed request goes; identical to `direct` when no proxy is configured. */
  readonly proxied: Dispatcher;
  /** Where a `shouldBypassProxy` host goes, so `NO_PROXY` is honored rather than tunnelled. */
  readonly direct: Dispatcher;
  /** Dispatchers this transport constructed; empty for a caller-supplied one (SEAM-14). */
  readonly owned: readonly Dispatcher[];
}

/**
 * The one `ProxyOptions.type` this transport can build a dispatcher for.
 *
 * undici's `ProxyAgent` is an HTTP `CONNECT` tunnel and takes its `uri` as a URL, so a `socks5://`
 * or `socks4://` one throws `InvalidArgumentError('Invalid URL protocol: …')` out of its
 * constructor. Core resolves `ALL_PROXY=socks5://host:1080` to `type: 'socks5'` quite legitimately
 * (`config/proxy.ts:372-380`, CFG-22), so the configuration can express a proxy neither shipped
 * transport can honour, and until 2026-09-05 the way you found out was an undici error escaping a
 * public factory untyped and undocumented (audit #67 / #81, `docs/deviations.md`).
 */
const SUPPORTED_PROXY_TYPE: ProxyType = 'http';

/**
 * TRANSPORT-30's "make the limitation discoverable rather than silently misbehaving", applied at
 * the earliest point that can: construction, before any dispatcher is allocated.
 *
 * A `TypeError`, matching {@link selectDispatchers}' other construction-time refusal and
 * deliberately outside the `IoError` tree — `retry/classify.ts` is an allow-list, so a
 * misconfiguration that no retry can fix is non-retryable for free (RETRY-2).
 *
 * @param proxy - the configured proxy.
 * @throws `TypeError` when `proxy.type` is anything but `http`.
 */
function requireSupportedProxyType(proxy: ProxyOptions): void {
  if (proxy.type === SUPPORTED_PROXY_TYPE) return;
  throw new TypeError(
    `unsupported proxy type \`${proxy.type}\`: undici's ProxyAgent is an HTTP CONNECT tunnel and ` +
      'cannot carry a SOCKS proxy, and @dexpace/transport-fetch has no proxy support at all. ' +
      'Configure an http proxy, or route SOCKS outside this SDK.',
  );
}

/**
 * The proxy URI plus its Basic credential, kept apart. `formatProxyOptions` is deliberately *not*
 * used here: it masks credentials as `***:***` for logging, and feeding that to `ProxyAgent` would
 * authenticate with the literal mask (TRANSPORT-30 — credentials must not leak, and must still work).
 */
function toProxyAgentOptions(proxy: ProxyOptions): ProxyAgent.Options {
  // `host` is stored bare, so an IPv6 literal needs its brackets back before it can be a URL authority.
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  const uri = `${proxy.type}://${host}:${String(proxy.port)}`;
  if (proxy.credentials === undefined) return {uri};
  const raw = `${proxy.credentials.username}:${proxy.credentials.password}`;
  return {uri, token: `Basic ${Buffer.from(raw).toString('base64')}`};
}

/**
 * One exclusive decision, made once, fixing both the dispatcher pair and its ownership. Supplying
 * both `dispatcher` and `proxy` fails loudly rather than silently picking one: a BYO dispatcher may
 * already be a `ProxyAgent`, and ignoring either option hides which is in force.
 */
function selectDispatchers(options: UndiciTransportOptions): DispatcherSet {
  if (options.dispatcher !== undefined && options.proxy !== undefined) {
    throw new TypeError(
      'supply either `dispatcher` or `proxy`, not both: a bring-your-own dispatcher may already be ' +
        'a ProxyAgent, and silently ignoring one of the two hides which is in force',
    );
  }
  if (options.dispatcher !== undefined) {
    const byo = options.dispatcher;
    return {proxied: byo, direct: byo, owned: []};
  }
  // Before anything is allocated: a refusal after `new undici.Agent(...)` would leak the direct
  // agent on the way out, with no transport for the caller to close it through.
  if (options.proxy !== undefined) requireSupportedProxyType(options.proxy);
  // Agent, not Pool: a Pool is bound to one origin at construction, but a general-purpose Transport
  // must reach whatever origin each Request names.
  const direct = new undici.Agent(options.agentOptions);
  if (options.proxy === undefined)
    return {proxied: direct, direct, owned: [direct]};
  const proxied = new undici.ProxyAgent(toProxyAgentOptions(options.proxy));
  return {proxied, direct, owned: [proxied, direct]};
}

/**
 * RFC 9110 `token`, which is what undici's `isValidHTTPToken` enforces on every header name
 * (`lib/core/util.js:547-587`): VCHAR minus the delimiters `"(),/:;<=>?@[\]{}`. Anchored and
 * one-or-more, so the empty name undici also rejects fails here too.
 *
 * `@dexpace/core` is deliberately laxer: `hasForbiddenNameByte` admits every printable ASCII byte
 * (`http/ascii-validation.ts:29-33`), so `X Custom` is a model-valid name that no native client on
 * this platform will carry.
 */
const RFC9110_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

/** The only two `Connection` values undici carries; anything else is `InvalidArgumentError`. */
const FORWARDABLE_CONNECTION_VALUES: ReadonlySet<string> = new Set([
  'close',
  'keep-alive',
]);

/**
 * Whether undici's own request validation would reject this header, which for TRANSPORT-12 means it
 * is dropped rather than allowed to fail the send.
 *
 * Only the *name* grammar and the `connection` value are checked. undici's value grammar
 * (`headerCharRegex`, `lib/core/util.js:598`) admits HTAB, 0x20-0x7E **and** obs-text 0x80-0xFF,
 * which is strictly wider than the outbound value rule `mapOutboundHeaders` has already applied
 * (HTTP-18), so no value that reaches here can fail there.
 *
 * @param name - the header name, as the caller spelled it.
 * @param value - the header value.
 * @returns `true` when the header must be dropped instead of dispatched.
 */
function isUnsendableHeader(name: string, value: string): boolean {
  if (!RFC9110_TOKEN.test(name)) return true;
  return (
    name.toLowerCase() === 'connection' &&
    !FORWARDABLE_CONNECTION_VALUES.has(value.toLowerCase())
  );
}

/**
 * undici's flat `[name, value, name, value, ...]` form -- the only shape that keeps a repeated name
 * repeated (HTTP-14) -- with every header undici would refuse degraded to a logged drop.
 *
 * The per-header guard is the same degrade `@dexpace/transport-fetch` gets for free from wrapping
 * `Headers.append` in a `try`/`catch` (`fetch-transport.ts:159-166`): undici validates at dispatch
 * rather than at construction, so this transport has to ask the question itself (TRANSPORT-12).
 */
function toUndiciHeaders(
  request: Request,
  forbidden: readonly string[],
  logDrops: (dropped: readonly string[]) => void,
): string[] {
  const {sent, dropped} = mapOutboundHeaders(request.headers, forbidden, {
    bodyDerivedMediaType: request.body?.mediaType,
  });
  const degraded = [...dropped];
  const flat: string[] = [];
  for (const [name, value] of sent.entries()) {
    if (isUnsendableHeader(name, value)) degraded.push(name);
    else flat.push(name, value);
  }
  logDrops(degraded);
  return flat;
}

/**
 * Extracts the proxy's HTTP status code from undici's `ProxyAgent` CONNECT-tunnel rejection:
 * `new RequestAbortedError(\`Proxy response (\${statusCode}) !== 200 when HTTP Tunneling\`)`
 * (`lib/dispatcher/proxy-agent.js:172` in 6.29.2).
 *
 * Matched by shape rather than gated on `UND_ERR_ABORTED` alone so an upstream undici version that
 * replaces `RequestAbortedError` with a dedicated proxy error still classifies identically.
 */
const PROXY_CONNECT_REFUSAL = /^Proxy response \((\d{3})\) !== 200\b/u;

function matchProxyStatus(value: unknown): number | undefined {
  if (!(value instanceof Error)) return undefined;
  const match = PROXY_CONNECT_REFUSAL.exec(value.message);
  return match === null ? undefined : Number(match[1]);
}

function parseProxyConnectStatus(error: unknown): number | undefined {
  const direct = matchProxyStatus(error);
  if (direct !== undefined) return direct;
  return error instanceof Error ? matchProxyStatus(error.cause) : undefined;
}

/**
 * Maps a proxy `CONNECT` tunnel refusal onto the SDK's retryability boundary (TRANSPORT-20,
 * RETRY-1/2). Transient statuses in CFG-35's shared retryable set (e.g. 502, 503, 504, 408, 429)
 * surface as `TransportFailureError` (an `IoError`, so `retry/classify.ts` retries them). Terminal
 * refusals outside that set (notably 407 Proxy Authentication Required, 403, 400, 501, 505)
 * surface as `DexpaceError` outside the `IoError` tree so no retry budget is spent on bad proxy
 * credentials or refused tunnel policies, while staying in the SDK error root and naming the
 * status. Neither path interpolates proxy credentials (TRANSPORT-30, XCUT-19).
 */
function mapProxyConnectFailure(status: number, error: unknown): DexpaceError {
  const message = `proxy refused CONNECT tunnel with HTTP ${String(status)}`;
  return isRetryableStatus(status)
    ? new TransportFailureError(message, {cause: error})
    : new DexpaceError(message, {cause: error});
}

/**
 * undici's codes that unconditionally mean the dispatcher itself was torn down.
 *
 * `UND_ERR_ABORTED` is deliberately absent here: undici 6.x overloads `RequestAbortedError` for
 * conditions on a live dispatcher (including `ProxyAgent` CONNECT refusals), so `UND_ERR_ABORTED`
 * only classifies as a client-internal cancellation when the dispatcher is actually destroyed or
 * closed (TRANSPORT-8, XCUT-1).
 */
const DISPATCHER_TEARDOWN_CODES: ReadonlySet<string> = new Set([
  'UND_ERR_DESTROYED',
  'UND_ERR_CLOSED',
]);

/**
 * `DispatcherBase`'s public lifecycle getters, which undici's shipped `Dispatcher` and
 * `ProxyAgent` types omit even though every concrete dispatcher exposes them.
 */
interface DispatcherLifecycle {
  readonly destroyed?: unknown;
  readonly closed?: unknown;
}

function isDispatcherTornDown(
  dispatcher: Dispatcher,
  ownedClosing: boolean,
): boolean {
  if (ownedClosing) return true;
  const state = dispatcher as unknown as DispatcherLifecycle;
  return state.destroyed === true || state.closed === true;
}

function isNativeCancel(error: unknown, dispatcherTornDown: boolean): boolean {
  const code = (error as {code?: unknown} | null | undefined)?.code;
  if (typeof code !== 'string') return false;
  if (DISPATCHER_TEARDOWN_CODES.has(code)) return true;
  return code === 'UND_ERR_ABORTED' && dispatcherTornDown;
}

/**
 * Maps one dispatch failure onto the SDK's error vocabulary. Extracted from `#dispatch` so the
 * branches read as one classification table rather than as control flow wrapped around a call.
 *
 * The first three branches are this transport's own: caller/timeout signal aborts, proxy `CONNECT`
 * refusals (which undici 6.x reports as `UND_ERR_ABORTED` on a live dispatcher), and genuine
 * dispatcher teardown. The permanent-versus-retryable question the fourth asks is
 * `@dexpace/transport-shared`'s {@link toDispatchFailure}, because the two shipped adapters
 * answered it oppositely for the same condition until audit #67 / #82: `ftp://` is
 * `UND_ERR_INVALID_ARG` here and a `fetch failed` with an `unknown scheme` cause over there, and
 * only this transport treated it as permanent. A shared table is what keeps that from recurring —
 * the same reason `abort-mapping.ts` exists.
 *
 * @param error - whatever the dispatch rejected with.
 * @param signal - the forked signal the dispatch was given.
 * @param dispatcherTornDown - whether the dispatcher that handled this call is closed or destroyed.
 * @returns the error to throw; never returns normally without one.
 */
function toDispatchError(
  error: unknown,
  signal: AbortSignal,
  dispatcherTornDown: boolean,
): Error {
  if (signal.aborted) return abortToSdkError(signal, error);
  const proxyStatus = parseProxyConnectStatus(error);
  if (proxyStatus !== undefined) {
    return mapProxyConnectFailure(proxyStatus, error);
  }
  if (isNativeCancel(error, dispatcherTornDown)) {
    // TRANSPORT-8: terminal, never retryable -- the dispatcher this send was routed over no longer
    // exists, so a retry over it cannot succeed.
    return new CancellationError('undici dispatcher was destroyed', {
      cause: error,
    });
  }
  return toDispatchFailure(error, 'undici dispatch failed');
}

/** What undici accepts as a request body; `undefined` is not one of them, `null` is. */
type UndiciBody = Exclude<Dispatcher.RequestOptions['body'], undefined>;

/** A request body prepared for one dispatch, plus the teardown an abandoned producer is owed. */
interface PreparedBody {
  readonly init: UndiciBody;
  readonly pump: BodyPump | undefined;
}

/**
 * Prepares one request body for dispatch: buffer it if it is small and replayable, stream it
 * otherwise. Exactly the two decisions the fetch twin makes, in the same order, and deliberately so
 * — there is **no** `kind === 'file'` branch here.
 *
 * There was one until 2026-09-05. It handed `createReadStream(path, {start, end})` to undici, which
 * is a genuinely shorter path to the wire — one fewer userspace copy — and it bypassed the
 * descriptor's own `writeTo`, so `@dexpace/body-file`'s `transferred === count` invariant never ran
 * (BODY-13). `content-length` is dropped outbound, so undici framed the body chunked and the wire
 * could not detect the short write either: a file truncated between `stat` and `send` POSTed its
 * remaining bytes and resolved 200, where the fetch transport raised `TransportFailureError`
 * (audit #67 / #81). A file body is now written through `writeTo` like any other, which is what
 * makes BODY-13 hold on both transports and what the shared conformance row asserts.
 *
 * TRANSPORT-28's SHOULD is not thereby abandoned so much as re-described: no user-space path in
 * either client reaches `sendfile(2)`, which `docs/deviations.md` item 13 has recorded since Phase
 * 8a, and the clause's MUST — a file body is replayable, and exactly its declared byte range reaches
 * the wire — is honoured by the descriptor itself, on both transports, by the same code.
 *
 * The zero-count case needs no branch either: `isMaterializable` admits `contentLength === 0`, and
 * `materializeBody` returns an empty buffer without ever opening a read stream.
 */
async function prepareBody(body: Body | undefined): Promise<PreparedBody> {
  if (body === undefined) return {init: null, pump: undefined};
  if (isMaterializable(body, MAX_MATERIALIZED_BODY_BYTES)) {
    try {
      return {init: await materializeBody(body), pump: undefined};
    } catch (error) {
      // Same classification the streaming branch gives the same failure -- see the fetch twin.
      throw new TransportFailureError('request body could not be written', {
        cause: error,
      });
    }
  }
  const pump = pumpBody(body);
  return {
    init: Readable.fromWeb(pump.readable as unknown as NodeReadableStream),
    pump,
  };
}

/**
 * Wraps undici's body in a web stream that reads only when pulled.
 *
 * Deliberately not `Readable.toWeb`: Bun's adapter keeps enqueuing after the controller closes and
 * throws `ERR_INVALID_STATE` the moment a response is closed without being fully read — which is
 * exactly TRANSPORT-25's close-without-reading path. Deliberately not a `start()` that attaches a
 * `'data'` listener either: that switches the Node stream into flowing mode and buffers the whole
 * body eagerly, defeating the same requirement from the other side. Async iteration is pull-based,
 * so a chunk is read only when the consumer asks, and `cancel` destroys the underlying body, which
 * is what returns the connection to the pool.
 */
function toDemandDrivenStream(body: Readable): ReadableStream<Uint8Array> {
  // `undefined` as the return type, not the default `any`: the done-result's `value` would
  // otherwise destructure as `any` and defeat the type-aware lint rules.
  const chunks = body[Symbol.asyncIterator]() as AsyncIterator<
    Uint8Array,
    undefined
  >;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const {done, value} = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      body.destroy(reason instanceof Error ? reason : undefined);
    },
  });
}

function adaptResponse(
  request: Request,
  result: Dispatcher.ResponseData,
  logDrops: (dropped: readonly string[]) => void,
): Response {
  const raw: [string, string][] = [];
  for (const [name, value] of Object.entries(result.headers)) {
    if (value === undefined) continue;
    // An array means a genuinely repeated header -- undici arrays ANY name it saw more than once,
    // not just `Set-Cookie`. Keep each value its own entry: `WWW-Authenticate` and
    // `Proxy-Authenticate` arrive this way from a server following RFC 7616 3.3, and collapsing them
    // to the first would hide every challenge after it (audit #67 / #74). `@dexpace/transport-fetch`
    // comma-joins the same response, which RFC 9110 5.3 makes equivalent; the conformance row
    // `a repeated inbound header keeps every value` asserts the two agree on the list.
    if (Array.isArray(value)) for (const each of value) raw.push([name, each]);
    else raw.push([name, value]);
  }
  const {headers, dropped} = degradeInboundHeaders(raw);
  logDrops(dropped);

  return (
    Response.newBuilder()
      .request(request)
      // A documented best-effort default: undici's ResponseData does not surface the negotiated HTTP
      // version any more than the WHATWG Response does (Deviation Ledger).
      .protocol(Protocol.HTTP_1_1)
      .status(Status.of(result.statusCode))
      .headers(headers)
      // undici's dispatcher always hands back a `BodyReadable`, even for a 204, a 304 or a HEAD --
      // so wrapping it unconditionally gave a caller an empty stream it had to read to discover
      // was empty, where the fetch twin on Node gave `null`. The two adapters now decide by the
      // same rule; `#exchange` dumps whatever this declines (audit #67 / #82).
      .body(
        hasNoResponseBody(request.method, result.statusCode)
          ? null
          : toDemandDrivenStream(result.body),
      )
      .build()
  );
}

/** Everything one dispatch needs that is not the request itself; keeps `max-params` at three. */
interface DispatchContext {
  readonly headers: string[];
  readonly body: UndiciBody;
  /** The forked signal handed to undici; detached by `send` the moment the response is delivered. */
  readonly fork: ForkedSignal;
}

/**
 * Destroys every dispatcher in reverse acquisition order and returns whatever failed, rather than
 * stopping at the first rejection. Teardown is best-effort by definition: a dispatcher that cannot be
 * released is not a reason to leak the ones behind it (TRANSPORT-15/16).
 */
async function releaseAll(
  dispatchers: readonly Dispatcher[],
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const dispatcher of [...dispatchers].reverse()) {
    try {
      await dispatcher.destroy();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

class UndiciTransport implements Transport {
  readonly #dispatchers: DispatcherSet;
  readonly #proxy: ProxyOptions | undefined;
  readonly #logDrops: (dropped: readonly string[]) => void;
  readonly #defaultTimeoutMs: number | undefined;
  readonly #forbiddenHeaders: readonly string[];
  readonly #reportProxyChallenge: (response: Response) => void;
  #closing: Promise<void> | undefined;

  constructor(options: UndiciTransportOptions) {
    // Before `selectDispatchers` allocates anything: a refusal afterwards would leak the agents it
    // built, with no transport for the caller to close them through (audit #67 / #82).
    requireValidDefaultTimeoutMs(options.defaultTimeoutMs);
    this.#dispatchers = selectDispatchers(options);
    this.#proxy = options.proxy;
    this.#logDrops = createDropLogger(
      options.headerDropLogging ?? 'first-per-name',
    );
    this.#defaultTimeoutMs = options.defaultTimeoutMs;
    this.#forbiddenHeaders =
      options.proxy === undefined
        ? UNDICI_FORBIDDEN_HEADERS
        : UNDICI_PROXIED_FORBIDDEN_HEADERS;
    this.#reportProxyChallenge = createProxyChallengeReporter(options.proxy);
    // TRANSPORT-30: undici cannot dispatch a custom challenge handler at all, so the limitation is
    // surfaced up front rather than discovered on a 407.
    warnIfCustomChallengeHandler(options.proxy);
  }

  async send(
    request: Request,
    options?: RequestOptions,
    signal?: AbortSignal,
  ): Promise<Response> {
    const composed = composeSignal(
      signal,
      options?.timeoutMs ?? this.#defaultTimeoutMs,
    );
    if (composed?.aborted) throw abortToSdkError(composed, composed.reason);

    // Headers BEFORE the body, deliberately -- the fetch twin evaluates them in this order too.
    // `prepareBody` starts a streaming producer eagerly, while `toUndiciHeaders` reads
    // `request.body.mediaType`, a getter on a caller-supplied Body that may throw. Preparing the
    // body first leaves such a throw with a live producer nobody can abandon, whose own later
    // rejection then reaches Node's default unhandledRejection policy (TRANSPORT-19, SEAM-30).
    const headers = toUndiciHeaders(
      request,
      this.#forbiddenHeaders,
      this.#logDrops,
    );
    const prepared = await prepareBody(request.body);
    // Dispatched with a fork the caller cannot reach: cancellation stays live for the whole in-flight
    // window and goes inert the moment the response is handed over (SEAM-16).
    const context: DispatchContext = {
      headers,
      body: prepared.init,
      fork: forkSignal(composed),
    };
    try {
      return await this.#exchange(request, context, prepared.pump);
    } finally {
      context.fork.detach();
    }
  }

  async #exchange(
    request: Request,
    context: DispatchContext,
    pump: BodyPump | undefined,
  ): Promise<Response> {
    const result = await this.#dispatch(request, context, pump);
    // The fork, not the caller's signal: it mirrors the source for as long as it stays attached,
    // which is exactly the in-flight window this check is about.
    const dispatched = context.fork.signal;

    if (dispatched.aborted) {
      // TRANSPORT-9 / SEAM-30: this response will never reach a caller, so this producer closes it.
      await result.body.dump().catch(() => undefined);
      await pump?.abandon(dispatched.reason);
      throw abortToSdkError(dispatched, dispatched.reason);
    }

    try {
      // TRANSPORT-22: a live socket is in hand, so any throw here must release it before propagating.
      const response = adaptResponse(request, result, this.#logDrops);
      if (response.body === null) {
        // Nothing references the `BodyReadable` any more, and an undrained one holds the pooled
        // connection open until the dispatcher times it out (TRANSPORT-25, SEAM-30). `dump` reads
        // and discards, which is what returns the socket to the pool.
        await result.body.dump().catch(() => undefined);
      }
      this.#reportProxyChallenge(response);
      return response;
    } catch (error) {
      result.body.destroy();
      // TRANSPORT-19: nothing is delivered on this path either, so the producer is owed its teardown
      // exactly as on the abort branch above.
      await pump?.abandon(error);
      throw error;
    }
  }

  async #dispatch(
    request: Request,
    context: DispatchContext,
    pump: BodyPump | undefined,
  ): Promise<Dispatcher.ResponseData> {
    const dispatcher =
      this.#proxy !== undefined &&
      shouldBypassProxy(this.#proxy, request.url.hostname)
        ? this.#dispatchers.direct
        : this.#dispatchers.proxied;
    try {
      // Raced, not sequenced, for the same two reasons as the fetch twin: a producer failure must
      // surface even while undici is still pending, and -- because the race keeps a handler on
      // `done` after it settles -- a producer that fails *after* delivery is an observed rejection
      // rather than one that reaches Node's default `unhandledRejection` policy (TRANSPORT-19).
      return await Promise.race([
        dispatcher.request({
          origin: request.url.origin,
          path: `${request.url.pathname}${request.url.search}`,
          method: request.method,
          headers: context.headers,
          body: context.body,
          // Always a real signal since audit #67 / #82: the fork is this transport's own
          // cancellation handle, not merely a relay for the caller's.
          signal: context.fork.signal,
          // TRANSPORT-1: pinned explicitly rather than inherited -- a BYO dispatcher may carry a
          // redirect interceptor, and the pipeline is the single redirect authority.
          maxRedirections: 0,
        }),
        producerFailure(pump?.done),
      ]);
    } catch (error) {
      // Read BEFORE the fork is pulled below, or every producer failure would look like a caller
      // abort and surface as a CancellationError.
      const tornDown = isDispatcherTornDown(
        dispatcher,
        this.#closing !== undefined && this.#dispatchers.owned.length > 0,
      );
      const mapped = toDispatchError(error, context.fork.signal, tornDown);
      await pump?.abandon(error);
      // TRANSPORT-9: when the producer lost the race, undici is still dispatching. Nothing awaits
      // it any more, so a response that arrives later would be dropped with its `BodyReadable`
      // neither read nor destroyed, holding the pooled connection. Pulling the fork takes the
      // dispatch down instead; on the path where undici itself rejected it is inert.
      context.fork.abort(error);
      throw mapped;
    }
  }

  /**
   * Releases every dispatcher this transport constructed, in reverse acquisition order, and never a
   * caller-supplied one (SEAM-14, TRANSPORT-15). Idempotent, and concurrent calls share one
   * teardown (TRANSPORT-16).
   *
   * `destroy()`, not undici's graceful `close()`: TRANSPORT-16 requires a non-blocking shutdown with
   * no unbounded await, and `close()` waits for every enqueued request to finish — one in-flight send
   * against a slow peer would stall teardown for that peer's whole timeout. Sends still in flight
   * therefore reject with the terminal `CancellationError`, which is also this transport's documented
   * SEAM-15 post-close mode: a send issued after `close()` cannot succeed over a dispatcher that no
   * longer exists, so it is not reported as a retryable failure.
   *
   * A dispatcher that fails to release does not strand the rest: every owned dispatcher is destroyed
   * before the failure is reported, so one bad pool cannot leak the others.
   *
   * @returns a promise that resolves once the owned dispatchers are released.
   * @throws `TransportFailureError` when one or more owned dispatchers failed to release. The
   * rejection is memoized like the success path, so a later `close()` reports the same failure rather
   * than falsely claiming a clean teardown.
   */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      // Every owned dispatcher is destroyed even when an earlier one rejects. A bare `for … await`
      // loop propagates on the first failure and leaks the pooled connections of every dispatcher
      // after it -- and `owned` is walked in reverse, so with a proxy configured the ProxyAgent
      // actually holding those connections is the one destroyed last.
      const failures = await releaseAll(this.#dispatchers.owned);
      if (failures.length > 0) {
        // A raw undici error would otherwise escape a public method untyped (NFR-7); the causes are
        // preserved rather than flattened to a message.
        throw new TransportFailureError(
          'one or more owned dispatchers failed to release',
          {
            cause:
              failures.length === 1
                ? failures[0]
                : new AggregateError(failures),
          },
        );
      }
    })();
    return this.#closing;
  }
}

// Single teardown path for `await using`, delegating to `UndiciTransport.close()` and installed at run
// time only when the symbol exists — the same guarded shape `SseStream` and `Page` use.
//
// DO NOT restore this as a plain `[Symbol.asyncDispose]()` class member. Node 20.3 is this package's
// declared floor (`engines.node`, checked by verify:runtime-floor) and predates the symbol, which
// arrived in 20.4. On the floor the computed key evaluates to `undefined` and binds the method to the
// string key `"undefined"` — a junk prototype entry, and no working disposal. Declaring it on the
// class would also emit it into the `.d.ts` unconditionally, promising consumers on the floor a method
// that is not there.
if (typeof Symbol.asyncDispose === 'symbol') {
  Object.defineProperty(UndiciTransport.prototype, Symbol.asyncDispose, {
    value: function asyncDispose(this: UndiciTransport): Promise<void> {
      return this.close();
    },
    writable: true,
    configurable: true,
  });
}

/**
 * Creates a `Transport` backed by `undici` — the full-featured option, with connection-pool control,
 * proxy support, and real `close()` semantics over the dispatchers it owns.
 *
 * `close()` is the single teardown path `docs/knowledge/harvested/resource-management.md` asks for, and the one
 * that actually destroys the dispatchers this transport owns. A `[Symbol.asyncDispose]` delegating to
 * it is installed at run time **when the runtime has the symbol**, which this package's declared floor
 * (`engines.node >=20.3`) does not — it arrived in Node 20.4. The return type therefore does not
 * promise `AsyncDisposable`: claiming it would type-check `await using` for a consumer sitting on the
 * floor, where the method is genuinely absent, and leak every pooled connection. Call `close()`, or
 * raise your own floor to 20.4+ and reach the symbol through a cast.
 *
 * @param options - optional transport settings.
 * @returns a transport ready to send; release it with `close()`.
 * @throws `TypeError` when both `dispatcher` and `proxy` are supplied; when `proxy.type` is
 * anything but `http` — undici's `ProxyAgent` cannot carry a SOCKS proxy, and neither can
 * `@dexpace/transport-fetch`, which has no proxy option at all; or when `defaultTimeoutMs` is not
 * an integer number of milliseconds in `1 .. 2**32 - 1`, which is `AbortSignal.timeout()`'s range.
 *
 * @public
 */
export function undiciTransport(
  options: UndiciTransportOptions = {},
): Transport {
  return new UndiciTransport(options);
}
