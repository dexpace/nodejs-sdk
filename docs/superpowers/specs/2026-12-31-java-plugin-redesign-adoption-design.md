# Adopting the Java plugin redesign in the Node SDK: design

**Date:** 2026-12-31 · **Written against:** `nodejs-sdk` `98e764e`, `java-sdk` `a3e09f01` ·
**Status:** proposed, waiting on the decisions in [section 6](#6-decisions-for-the-maintainer)

In December 2026 the Java SDK replaced its stage pipeline with plugins and one engine
([java-sdk#601](https://github.com/dexpace/java-sdk/pull/601), renamed in
[#613](https://github.com/dexpace/java-sdk/pull/613)). This document says what the Node SDK should take
from that, in what form, and what it should leave behind.

## 1. Recommendation

**Adopt the model, not the API, and do it before the first publish.**

- The Node SDK is a faithful port of the design Java deleted. Its spec holds exactly the 645 requirement IDs
  of Java's pre-redesign snapshot (`941cb742`), so it also inherited that design's faults. Four separate
  credential leaks come from it ([B2 to B5](#2-defects-found-in-the-node-sdk-today)).
- Much of what Java built solves JVM problems: the sync/async split, executors, blocking hooks and
  thread-bound context. Node already has one async stack. None of that should be ported.
- All nine packages are at `0.0.0`. Every change here is free now and breaks somebody after a publish.
- The size is manageable. Swapping the pipeline deletes or replaces 9% of core's 11,023 code lines and edits at
  most 17%. Counting every other change in this document, about half of core is untouched. The decision logic
  (redirect rules, retry engine, Digest, token cache) does not depend on the pipeline.

**Fix the defects in section 2 first.** Checking the redesign meant running the Node SDK hard, and that
turned up two critical bugs that have nothing to do with the redesign's schedule.

## 2. Defects found in the Node SDK today

"Checked" counts independent reproductions: **2** means two scripts written separately agree, **1** means one
script. "Fix" says whether a small fix can land now or whether the redesign is the fix. A star (\*) marks a fix that
changes behaviour a spec row or a test pins today, so it needs a deviation entry or a test change with it.

### Critical

| # | Defect | What was observed | Fix | Checked |
|---|---|---|---|---|
| B1 | `fetchTransport` can return an empty body with status 200 and no error. It keeps `fetchResponse.body` but drops the native `Response` (`fetch-transport.ts:210-214`). When that is garbage collected, Node cancels the unread body | 30 responses of 5 MiB, sent and then read: 26 came back empty on Node 22. Raw `fetch` and `undiciTransport`: 0 | Now | 2 |
| B2 | Pagination sends real credentials to an origin the server chooses. Each page is sent as a fresh request, so the auth step sees no redirect | `Link: <https://evil.test/p2>; rel="next"` with the default preset and bearer auth: `evil.test` receives `Authorization: Bearer SECRET` | Now\*: the paginator throws when the origin changes (`PAGE-19`) | 2 |

### High

| # | Defect | What was observed | Fix | Checked |
|---|---|---|---|---|
| B3 | Credential headers other than `Authorization`, `Cookie` and `Proxy-Authorization` follow a cross-origin redirect | A caller's `X-Api-Key` reaches the foreign host. `fetch`, got and axios do this too | After [D3](#6-decisions-for-the-maintainer)\* | 2 |
| B4 | Nesting pipelines turns off credential stripping. The outer guard removes the marker header before the inner auth step reads it | `standardResilience(innerWithAuth)`: the foreign host receives the bearer token | Redesign | 2 |
| B5 | A step inside redirect re-adds its secret on the foreign hop, and has no way to know the hop is foreign | A tenant token leaks from each of the 4 stages tried | Redesign | 2 |
| B6 | A slow or endless error body hangs the call. `toHttpError` keeps reading past its 1 MiB cap, and the retry engine reads through it | A dripping 503 with `timeoutMs: 500` and `totalTimeoutMs: 500` is still pending at 2.5 s on both transports. 200 MB were read from a 200 MB error body | Now | 2 |
| B7 | A page that fails, or an abort between pages, ends pagination as if it were complete | HTTP 500 on page 2, with an extractor that defaults to `[]`: the loop ends normally with page 1's items. The same happens on an abort | Now\* | 2 |
| B8 | `timeoutMs` limits one send, not the call | `timeoutMs: 300` against a hanging server: 1.5 s and 3 sends | Redesign | 2 |
| B9 | The caller's `signal` stops working once headers arrive | Abort during a body read: still pending 2 s later. Native `fetch` rejects at once | Redesign | 2 |
| B10 | The default preset repeats writes | One `send()` of a POST with no idempotency key, to a server that commits and then drops the socket: 3 charges | Decision D2 | 2 |
| B11 | A body over 1,000,000 bytes, or a one-shot body, loses its `Content-Length` | A server that requires a length answers 411 at 1,000,001 bytes, 200 at 900,000 | Now | 2 |
| B12 | `fetchTransport` leaks the file handle when the server answers an upload early | 10 uploads refused with 413: 10 handles still open after `close()`. undici: 0 | Now | 2 |
| B13 | A connection lost mid-body surfaces as a raw `TypeError` or `SocketError` | `isIoError` is false for both | Now | 2 |
| B14 | The SSE parser awaits per byte | 12.1 promises per byte. A push parser matched it on 4,000 random splits at over 100x less CPU | Now | 2 |
| B15 | At `body` log level, `send()` waits for the response body, and neither abort nor timeout ends the wait | Still pending at 3 s | Redesign | 2 |
| B16 | A second `authStep` is dropped without an error | Adding auth to a flattened preset sends no credential | Now\*: throw | 2 |
| B17 | OAuth scopes are accepted and never used | A `write` operation is sent with the token fetched for `read`. The provider receives no arguments | Redesign | 2 |
| B18 | The adapters cannot be installed once published. Peers say `workspace:*`, and changesets publishes through npm, which does not rewrite it | `npm install` of a packed adapter: `EUNSUPPORTEDPROTOCOL`. Not listed in `docs/first-release.md` | Now, release blocker | 2 |
| B19 | `standardResilience` fails every send on Cloudflare Workers: `enterWith() is not implemented` | Run on workerd. Counts only if Workers is a target ([D5](#6-decisions-for-the-maintainer)) | Redesign | 1 |

### Medium

| # | Defect | Fix | Checked |
|---|---|---|---|
| B20 | A token provider that calls its own client overflows the stack, or hangs if it awaits first. One hung token fetch blocks every later call | Now: detect and throw | 2 |
| B21 | `X-RateLimit-Reset` in milliseconds parks a retry for 365 days | Now\*: cap it (`RETRY-18`) | 2 |
| B22 | Retry and redirect log records go to the global logger, not the client's | Redesign | 2 |
| B23 | `console.log` and `JSON.stringify` of `ProxyOptions` print the password | Now | 2 |
| B24 | A malformed `Location` is logged raw, including `user:pass@` and `?code=` | Now\* (`REDIR-28`) | 2 |
| B25 | Two pipeline branches running at once share one mutable request, so both send the last one written | Redesign | 2 |
| B26 | `PipelineBuilder.append()` silently ignores a value that is not a step, `idempotencyKeyStep()` included | Redesign | 2 |
| B27 | `require('@dexpace/core')` fails on Node 22, which can load ES modules that way. `exports` has only an `import` condition | Now: one word per package | 2 |
| B28 | A proxy refusal (407, or a passing 502/503) surfaces as `CancellationError` and is never retried | Now | 1 |
| B29 | With two copies of core installed, retries stop without an error, because the classifier uses `instanceof` | Now: `Symbol.for` brands | 1 |
| B30 | A step that throws after receiving a response leaks that response | Redesign | 1 |
| B31 | Exhausted attempts return the 503, but a delay that would pass the budget throws | Redesign | 1 |
| B32 | `body` logging replaces the real network error with `ReadableStream is locked` | Redesign | 1 |
| B33 | The documented claim that an OpenTelemetry tracer needs no adapter is false: 5 type errors, and child spans become siblings | Redesign | 1 |
| B34 | A long-lived signal combined with `timeoutMs` leaks about 176 bytes per send | Redesign | 1 |

## 3. What to adopt

The current behaviour behind each item was checked by running it. Most proposals were prototyped too; section 8 lists
what was not.

### 3.1 Security

**An always-on origin check, last thing before the transport.** *Value high, cost M.*
The runtime compares each outgoing URL with the origin passed to `send()`, plus `trustedOrigins`. On any other
origin it drops credentials. It lives in the runtime's final dispatch, so no plugin can remove it, reorder it or
add a header after it. Auth is skipped on an untrusted origin, so no token is fetched for it. This replaces the marker
header, `stripCrossOriginMarkerStep` and `withRedirect`. A prototype took the leaking cases from 38 to 3 with no
configuration. The last 3 need an option:

- `secretQueryParameters: ['api_key']`, because a query arrives inside the server's `Location`, so its names must be listed.
- `trustRequestOrigin: false` with `trustedOrigins: [baseUrl]`, for clients that know their base URL. Generated clients
  should always set this.

The trusted origin has to survive two hand-offs. Pages carry it in an internal symbol-keyed slot of the call options,
which object spread copies. Nested clients carry it through `client.asTransport()`, as in Java.
*Limit:* a hand-written wrapper, `{execute: r => inner.send(r)}`, still compiles and loses it. The inner client then
trusts whatever origin it is handed, unless it sets `trustRequestOrigin: false`.

*Different from Java:* Java strips headers whose names were registered as secret, so an unregistered one leaks.
Node should keep only an allow-list (`accept*`, `content-*`, `range`, `user-agent` and similar) and let callers
extend it with `crossOriginHeaders`. This is decision [D3](#6-decisions-for-the-maintainer).
*Against:* harmless vendor headers such as `X-GitHub-Api-Version` are dropped until listed, which can fail
confusingly. The drop must be logged by header name.

Also accept only `http:` and `https:` URLs. Today the fetch transport will run a `data:` URL taken from a `Link` header.

### 3.2 Composition

**Two attach points and runtime-owned slots, replacing 16 stages.** *Value high, cost L.*
A plugin runs once per `call` (outside redirect and retry) or once per `attempt` (inside them). Redirect, retry,
auth and logging become typed options, so they cannot be duplicated or misordered. Plugins run in array order, first
outermost, and derived clients share plugin instances and their state. The ten non-pillar stages only
ever formed five distinct regions, and seven of the nine builder edit verbs are used nowhere outside their tests.

*Against:* request signing needs a place after auth, so this must ship together with 3.3. HMAC signing works in the
prototype; SigV4 and DPoP must be tried before phase 3 is committed to. Anything else that has to see the final bytes
belongs in a transport wrapper. The public API shrinks by only about 5%; the gain is fewer concepts, not fewer exports.

**A re-callable `next(request)`.** *Value high, cost M.*
The request is an argument, so there is no hidden current request (B25). Calling `next` again closes the previous
response. Hedging, cache revalidation and token replay become ordinary plugins.

*Different from Java:* concurrent `next` calls are allowed, each with its own signal, so a hedge can cancel the loser.

A cancelled web stream reads as an empty body, not as an error, so a mistake here loses data silently. The first
prototype did exactly that. These rules fixed it, and five scenarios pass with them:

1. `next` throws once the plugin has returned.
2. Returning a response that a later `next` closed throws.
3. When the plugin returns, branches still in flight are aborted and losing responses are closed. Each branch has its
   own controller: aborting a shared one also cuts the winner's body.
4. If the plugin throws, every response it holds is closed (B30).
5. A plugin that calls `next` once and returns a different response must close the original, as in Java.

**`createClient({...})` and `client.with({...})`.** *Value high, cost M.*
These replace `standardResilience`, `PipelineBuilder` and `seedFrom`. A plugin is a plain object with a string
`name`; duplicate names throw. `with(parent => ...)` receives the parent's plugins as a flat list, so one can be
filtered out by name. `describe()` returns the resolved order as data, and `console.log(client)` shows it.

### 3.3 Authentication

**Named authenticators and an OpenAPI-shaped `security` option.** *Value high, cost L.*
`security: [{petstore_auth: ['read:pets']}, {api_key: []}]` is the OpenAPI structure as written. It replaces the
closed scheme union, `AuthTiers`, `AuthDescriptor`, `AuthRequirement` and the two option slots. It makes these
possible: two keys at once, keys in the query string, two OAuth schemes in one client, scopes per operation (B17),
and custom signers. TypeScript checks the scheme names where they are written.

*Different from Java:*
- Signers are marked `signs: true` and always run last, instead of relying on registration order.
- `security` is required next to `schemes`. In Java, leaving it out sends requests anonymously.

As in Java, Basic credentials are sent up front. Today 10 calls cost 20 requests, and one-shot uploads fail with 401.
*Limit:* scheme names are checked by the compiler where the client is created. A misspelt name in a per-call `security`
is a runtime error.

**A token source of `({scopes, signal}) => string | {token, expiresAt}`.** *Value high, cost M.*
The current cache already handles shared fetches, refresh-ahead and bursts of 401s correctly, so keep it and add
one cache per scope set, a fetch timeout, and a short pause after a failed refresh.

### 3.4 Calls and time

**One options object: `send(request, {signal, timeoutMs, ...})`.** *Value high, cost M.*
Today `signal` is a third positional argument, and from JavaScript `send(request, {signal})` silently ignores the
signal. Drop the `RequestOptions` class and its builder; validate and freeze a plain object at `send`.

**`timeoutMs` for the whole call and `attemptTimeoutMs` for one send.** *Value high, cost M.*
The call timeout runs until `send()` settles. That is normally when the final headers arrive, so it never cuts off a
download or an event stream, but it does cover an error body that `throwOnHttpError()` reads. An attempt timeout can be
retried; a call timeout cannot.
*Against:* in ky and the Anthropic SDK, `timeout` means one attempt.

**A body idle timeout on the transports.** *Value medium, cost S.*
Java now limits the gap between body bytes to 10 s (`TRANSPORT-37`). The Node transports set nothing, which leaves
undici's own default: 300 s by its documentation, not measured here. Expose it as an option and keep a longer default
than Java's, because quiet event streams are common.

**The caller's signal stays live until the body ends.** *Value high, cost M.*
*Different from Java,* where cancelling after delivery does nothing. `fetch` keeps the signal live, and Node users
expect it. This changes how the port reads `SEAM-16`: decision [D4](#6-decisions-for-the-maintainer).

**Delete the context chain, `contextStore` and `recovery/`.** *Value high, cost M.*
`contextStore` is written on every call and never read outside tests. Of the context chain, two internal readers use
two fields. `recovery/` is a second execution model that nothing in the SDK uses. Plugins get
`ctx = {call, hop, attempt, signal}` instead; `ctx.call` is one stable object per `send`, so a `WeakMap` keyed by it can
hold a plugin's private state.

### 3.5 Retry and redirect

*Value high, cost S each.*

- `maxRetries` everywhere. Today the client option counts sends and the per-call option counts retries.
- `maxRetryAfterMs`, default 60 s. A longer server hint returns the response instead of waiting (B21).
- `shouldRetry(attempt)` and `delay(attempt)`, where `undefined` means "use the default". ky and p-retry use the
  first name. Java's separate class for `X-Should-Retry` becomes a one-line recipe.
- One outcome when retries run out: always return the last response (B31).
- `idempotent: true` as a per-call option, so an API that knows a POST is safe can allow its retry (D2).
- `idempotencyKey()` and `throwOnHttpError()` as plugins. The first exists today but cannot be installed (B26).
- Pass the request, the resolved target and a cross-origin flag to the redirect predicate.

### 3.6 Observability

**Typed events per client, mirrored to `node:diagnostics_channel`.** *Value high, cost M.*
`client.events.on('call.finished', ...)` does the job of Java's `CoreEvents` and `Monitor`. Start with call started and
finished, attempt finished, retry scheduled and redirect followed; add Java's auth, credential and stripped-secret events
with the slots that raise them. Plugins raise their own through `ctx.call.emit`. The mirror lets monitoring agents
observe clients they did not create. Channels alone are not enough: they are process-wide, a subscriber that throws
raises `uncaughtException`, and browsers lack them. An event nobody listens to costs about 11 ns.
*Against:* the mirror needs a `node:` import, which must sit behind a conditional export (see D5).

**Record response bodies as the caller reads them.** *Value high, cost M.* Java's rule, built on a pull-driven stream
rather than a `TransformStream`, which reads one chunk ahead. Fixes B15 and B32.

**Split tracing from logging, and shape it like OpenTelemetry.** *Value high, cost M.*
With `startActiveSpan(name, options, fn)`, a real OpenTelemetry tracer fits with no adapter (compiled).

**Delete the metrics interfaces and the global logger and configuration.** *Value high, cost M.* Metrics become an event
listener, as in Java. Each client takes one `logger`.

### 3.7 Transport interface

**`execute(request, {signal})`, with deadlines and error mapping moved into core.** *Value high, cost M.*
Both shipped transports read one field from the options they are given. A small third-party transport that honours
`signal` gets timeouts, retries and cancellation wrong today; 13 lines in the runtime corrected all four failures
without touching it. The method is not called `send`, so passing a client where a transport is expected becomes a
type error, and nesting has to be asked for with `asTransport()`. The accidental form is the mistake behind B4.

### 3.8 Smaller additions

The first two are Node-only. The last two follow Java's test kit and its allocation check.

| Item | Why | Value | Cost |
|---|---|---|---|
| `response.json()` and `response.json(schema)` | Reading checked JSON takes a nested `decodeSuccessResponse` call with three arguments, and the SDK's own docs fall back to `JSON.parse(await r.text())` | High | S |
| `headers` and `request` on `HttpStatusError` | Request IDs are lost today | High | S |
| `@dexpace/testing` | Plugin and transport authors have nothing usable: one kit is internal, the other private. Ship after the plugin API settles | Medium | M |
| An allocation check in CI | Redirect plus retry allocate about 16 KB per call today and about 6 KB in the prototype, which has no tracing yet. The full default preset is about 32 KB. Bytes per call repeat exactly across runs | Medium | S |

Useful, but better after the first release because each can be added without breaking anyone: typed per-call attributes, a
per-call log level, size limits on `text()` and `json()`, and a warning for responses that are never closed.

## 4. What not to port

| Java feature | Why not in Node |
|---|---|
| Sync and async drivers, executors, schedulers, event-loop checks | There is one async stack |
| `fork`, `await`, `sleep`, `awaitCondition`, `onAbort` | Promises, timers and `AbortSignal` do this. Keep the `Clock` interface for tests |
| `ContextPropagator`, MDC handling | `AsyncLocalStorage` does this |
| Separate request, response and failure hooks | They exist because Java hooks must not block. One middleware shape covers all three |
| `Order.before` / `after`, `requiredPlugins` | No built-in Java plugin uses them. Array order is enough once slots are owned. Can be added later |
| `minSdkVersion` | `peerDependencies` does this, and a check would need a version parser in core |
| `sendSubrequest`, `detachedSideSender` | Passing `ctx.signal` binds a side request; leaving it out detaches it |
| `DateHeader`, per-status exception classes | A five-line plugin; `status` plus a mapping function |
| `OpenEnum`, `JsonField`, the raw JSON tree | `'a' \| 'b' \| (string & {})`, and `JSON.parse` output is already the tree |
| Hand-written origin parsing | `URL` already handled all 28 lookalike spellings tried |

## 5. The proposed API

This surface and the sample below were compiled as one unit under the repository's strict TypeScript settings. Six misuses
were confirmed to fail: a misspelt scheme, schemes without `security`, a client passed as a transport, an unknown option,
`next()` without a request, and an unknown event name. Names are proposals.

```ts
interface Transport {
  execute(request: Request, context: {readonly signal: AbortSignal}): Promise<Response>;
  close?(): Promise<void>;
}

type Next = (request: Request, init?: {readonly signal?: AbortSignal}) => Promise<Response>;
type Middleware = (request: Request, next: Next, ctx: CallContext) => Promise<Response>;

interface Plugin {
  readonly name: string;           // by convention, the npm package name
  readonly call?: Middleware;      // once per send, outside redirect and retry
  readonly attempt?: Middleware;   // every attempt, inside redirect and retry, outside auth
}

interface CallContext {
  readonly call: Call;             // stable per send: id, options, signal, remainingMs(), isTrusted(url), emit()
  readonly hop: number;
  readonly attempt: number;
  readonly signal: AbortSignal;    // always present
}

interface Authenticator {
  authenticate(request: Request, ctx: AuthContext): Request | Promise<Request>;
  onChallenge?(rejected: Request, response: Response, ctx: AuthContext): Request | undefined | Promise<Request | undefined>;
  readonly signs?: boolean;        // always runs last
}

interface HttpClient {             // no close(): whoever made the transport closes it
  send(request: Request, options?: CallOptions): Promise<Response>;
  with(change: Partial<ClientOptions> | ((parent: ResolvedClientOptions) => Partial<ClientOptions>)): HttpClient;
  asTransport(): Transport;        // explicit nesting; carries the trusted origin
  describe(): readonly {readonly slot: string; readonly name: string}[];
  readonly events: EventHub;
}
```

At the call site:

```ts
const client = createClient({
  transport: undiciTransport(),
  auth: {
    schemes: {
      petstore_auth: bearer(({scopes, signal}) => fetchToken(scopes, signal)),
      api_key: apiKey(key, {header: 'X-Api-Key'}),
    },
    security: [{petstore_auth: ['read:pets']}, {api_key: []}],
  },
  retry: {maxRetries: 4},
  plugins: [idempotencyKey(), throwOnHttpError()],
  logger,
});

await client.send(request, {signal, timeoutMs: 5_000, attemptTimeoutMs: 1_000});

// Derive a client with one thing changed.
const noRetry = client.with({retry: false});

// A complete third-party plugin.
const tenant = (id: string): Plugin => ({
  name: '@acme/tenant',
  call: (request, next) => next(request.withHeader('X-Tenant-Id', id)),
});
```

`Request.withHeader` is new. Setting one header takes nested builder calls today.

## 6. Decisions for the maintainer

| # | Question | Recommendation | Strongest argument against |
|---|---|---|---|
| D1 | Redesign before the first publish? | **Yes.** No user has to migrate, and the current pipeline has two credential leaks (B4, B5) that only a new one closes | Java's version is only days old and may still move; a `0.x` release may break too |
| D2 | Should a POST without an idempotency key be retried? | **Only when it was refused before being processed:** a failed connection or a 429. Otherwise require a key or `idempotent: true`. RFC 9110 says much the same, and got, ky and undici exclude POST by default. Java's design proposes the stricter RFC rule but left it as an open spec question (java-sdk#566), so Node would go first | Unkeyed POSTs stop surviving a 503 |
| D3 | On an untrusted origin, keep only known-safe headers, or drop only registered secrets as Java does? | **Keep only known-safe headers.** Forgetting to register a secret leaks it; forgetting to list a safe header only drops it | A dropped version header fails confusingly; `fetch`, got and axios keep them; the two SDKs would differ |
| D4 | Should the caller's signal cover the response body? | **Yes,** to match `fetch` | `AbortSignal.timeout()` passed as `signal` would then cut off streams, as it does with `fetch` |
| D5 | Are Cloudflare Workers and browsers launch targets? | **Needs your answer.** If yes, core must load without `node:async_hooks` and `node:diagnostics_channel`. Passing the span explicitly removes the first; a conditional export handles the second | More runtimes to test |
| D6 | Raise the Node floor from 20.3 to 22.12? | **Yes.** Node 20 reached end of life on 2026-04-30. It brings `Symbol.asyncDispose` without guards, and `require()` of ES modules | Drops users still on Node 20 |
| D7 | Replace the Node spec with Java's current one? | **Yes.** All 645 texts are identical to the old snapshot, so this is a replacement, not a merge | The code trails the spec until phase 3 ends |
| D8 | Rename `Request`, `Response` and `Headers`, which shadow the platform globals? | **No strong view.** `HttpRequest` and so on would end a common confusion | Touches most files, and is only free now |

## 7. Migration

**Spec.** 645 IDs become 664: 138 new, 119 retired, 188 reworded, 338 unchanged. By judgement, 24 of the new ones have
no Node equivalent and need about six deviation entries. Choosing differently from Java adds more: at least D2 (`RETRY-5`),
D3 (`TRUST-2`, `TRUST-3`), duplicate plugin names (`PLUG-1`), no name-based ordering (`PLUG-5` to `PLUG-7`) and signers last
(`AUTH-40`).

**API.** Of core's 259 exports, the pipeline swap removes 31 and changes 28. The auth, logging and metrics changes in
section 3 remove more, not yet counted. No other package's source uses the pipeline model.

**Replace in place.** Java kept the old runtime beside the new one because no intermediate commit would have compiled.
The same is true here, so inside the phase 3 branch the old pipeline stays compiling and unexported until the last commit.
Nothing is published, so no compatibility layer is needed. The behaviour tests carry over with their assertions unchanged.

| Phase | Content | Size |
|---|---|---|
| 0 | The "Now" fixes in section 2, one pull request each, B1 and B2 first. Starred ones carry their deviation entry | S each |
| 1 | Replace the spec, record deviations, update the ID counts pinned in `scripts/knowledge.test.mjs`. Add a gate that every cited ID exists. It must accept retired IDs at first: core source cites them 412 times | M |
| 2 | `HttpClient`, the transport interface, call options, timeouts and signal. `verify:consumer-types` nests a pipeline as a transport today and changes here | M |
| 3 | `createClient`, plugins, auth, origin check, events. Delete stages, contexts and `recovery/`. Stop accepting retired IDs | L |
| 4 | Renames, `@dexpace/testing`, allocation gate, documentation | M |
| 5 | Squash the 48 pending changesets and publish | S |

**Main risk:** between phases 1 and 3 the code is measured against a spec it does not yet meet. The phase plan needs an
owning phase for every new ID.

## 8. How this was checked, and what was not

Eight investigations ran in parallel, one per theme. Each had to prove or disprove its claims by running code against
the built packages. Every critical and high defect except B19 was then reproduced again with separately written scripts.
A ninth reviewer, who had not seen the reasoning, then tried to break this document. That review found the hedging data
loss, the nesting limit and the starred fixes, among other corrections now included above.

Not verified:

- Java's behaviour was read from its source and spec, not run.
- Runs were on Node 22, with spot checks on 20.3 and 24. The pinned Bun 1.3.14 was not used; Bun checks ran on 1.4.5.
- B1 was not tested on Node versions between 20.3.0, where it does not occur, and 22.24.
- SigV4 and DPoP signing were not tried. HMAC signing was.
- The pieces were prototyped separately. The full API in section 5 was compiled, but never run as one client.
- `asTransport()` and the internal slot for pages are designed, not built.
