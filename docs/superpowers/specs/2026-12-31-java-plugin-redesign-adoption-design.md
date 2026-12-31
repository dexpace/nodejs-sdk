# Adopting the Java plugin redesign in the Node SDK: design

**Date:** 2026-12-31, revision 2 · **Written against:** `nodejs-sdk` `98e764e`, `java-sdk` `a3e09f01` ·
**Status:** proposed, waiting on the decisions in [section 7](#7-decisions-for-the-maintainer) ·
**Tracking:** [#116](https://github.com/dexpace/nodejs-sdk/issues/116)

In December 2026 the Java SDK replaced its stage pipeline with plugins and one engine
([java-sdk#601](https://github.com/dexpace/java-sdk/pull/601), renamed in
[#613](https://github.com/dexpace/java-sdk/pull/613)). This document says what the Node SDK should take from that, in what
form, in what order, and what it should leave behind.

## 1. Recommendation

**Ship the new public API before the first publish, on the engine that exists. Replace the engine later, or never.**

- The Node SDK is a port of the design Java deleted. Its public surface (16 stages, one-shot `next`, a third positional
  `signal`, a closed set of auth schemes) is what users would be stuck with after a publish. All nine packages are at `0.0.0`,
  so changing it is free now.
- The engine underneath is not the problem. A reviewer built the proposed API on the current pipeline: 764 lines added and
  109 removed in 21 files, with 10 of 2,526 tests breaking. It fixed 11 of the 15 defects that the first version of this
  document said needed a new engine.
- Once stages and steps are no longer exported, replacing the engine breaks nobody. It can wait until there is a reason.
- Much of what Java built solves JVM problems: the sync/async split, executors, blocking hooks, thread-bound context. None of
  that should be ported.

**Fix the bugs in [#116](https://github.com/dexpace/nodejs-sdk/issues/116) first.** The empty response bodies
([#117](https://github.com/dexpace/nodejs-sdk/issues/117)) and the packaging blocker
([#130](https://github.com/dexpace/nodejs-sdk/issues/130)) do not depend on anything here. Neither does the small fix that
stops pagination from sending credentials to another host ([#185](https://github.com/dexpace/nodejs-sdk/issues/185)).

### What changed from revision 1

Five reviewers built and attacked the first version. The main changes:

| Revision 1 | Now | Why |
|---|---|---|
| Replace the engine before release | Keep it; put the new API on top | It works, at a fraction of the cost and risk |
| Trust the origin passed to `send()` | Client credentials go only to listed origins | Every way of carrying the trusted origin along could lose it |
| `onChallenge` on authenticators | `onResponse`, for every response | A signer never saw AWS clock-skew errors or rotating DPoP nonces |
| Five rules for `next` | Five different rules | Two of the old ones contradicted each other and could lose a body |
| `call` and `attempt` hooks | `onCall` and `onAttempt`, one required | Every JavaScript function has `name` and `call`, so any function passed as a plugin |
| Caching as a plugin | Caching as a transport wrapper | Plugins run before auth, so a cache cannot tell users apart |
| Request building left out | Included | It is what users type most |

## 2. Alternatives considered

| | Approach | Verdict |
|---|---|---|
| A | Only fix the bugs; keep the public API | Rejected. It publishes the stage API, which would then need a breaking release to replace |
| B | **New public API on the current engine; replace the engine later if needed** | **Chosen** |
| C | New API and new engine before release (revision 1) | Rejected for now. One client with every feature was built and runs, in about 1,070 lines without Digest, logging or tracing. It brings lower allocation and fewer internal concepts, and nothing a user can see |

Java rejected patching its pipeline because it "keeps two stacks and the drift class of bugs". Node has one stack, so that reason does
not apply here.

**What B costs.** Redirect and retry allocate about 16 to 18 KB per call today and about 25 KB with the new API on the current
engine, before any tuning. The new engine used about 9 KB without a response body and 16 KB with one. No difference in latency
was measurable over a local connection.

## 3. What to adopt

### 3.1 Trust

[#197](https://github.com/dexpace/nodejs-sdk/issues/197), which settles
[#186](https://github.com/dexpace/nodejs-sdk/issues/186), [#187](https://github.com/dexpace/nodejs-sdk/issues/187),
[#188](https://github.com/dexpace/nodejs-sdk/issues/188), [#189](https://github.com/dexpace/nodejs-sdk/issues/189),
[#190](https://github.com/dexpace/nodejs-sdk/issues/190), [#194](https://github.com/dexpace/nodejs-sdk/issues/194) and
[#195](https://github.com/dexpace/nodejs-sdk/issues/195)

The client keeps two kinds of trust apart:

1. **The client's own credentials** go only to origins it lists: `baseUrl` and `trustedOrigins`. Creating a client with `auth`
   and neither of them is an error, at compile time and at run time. `trustRequestOrigin: true` opts out, for general-purpose tools.
2. **Headers the caller puts on a request** also go to that request's own origin, as with `fetch`.

Rules:

- The check runs in the final dispatch, so nothing a plugin passes to `next()` can skip it. Plugins are still trusted code.
- On any other origin, only headers on a fixed safe list are kept: exact names such as `accept`, `content-type`, `range`,
  `user-agent`, `traceparent` and `x-request-id`. `crossOriginHeaders` extends it.
- Once a redirect chain leaves the trusted origins, it stays untrusted.
- A request body is never sent to an untrusted origin.
- A call that needs credentials and is aimed at an unlisted origin fails before anything is sent. It does not go out anonymously.
- `Paginator` stops with an error when a next page is neither on the first page's origin nor on a listed one.
- Authenticators declare the query parameters they write, so those are removed too.
- Only `http:` and `https:` requests are sent.
- Responses and errors carry the request as the caller sent it, without credentials.
- Dropped headers are logged and raised as an event, by name only.

All of these rules except the paginator, query-parameter and response ones were run on the integrated client: 15 of 15 scenarios
behaved as described, and they are listed in the issue as acceptance criteria. Because trust comes from an explicit list, nothing has to be passed between pages or nested clients, and even
a hand-written wrapper around a client is safe.

*Different from Java:* Java trusts the origin of the request, carries it along internally, and strips headers whose names were
registered as secret.
*Against:* a client with `auth` needs one more line, and a vendor header such as `X-GitHub-Api-Version` is dropped until listed.

### 3.2 Plugins and `createClient()`

[#156](https://github.com/dexpace/nodejs-sdk/issues/156), [#157](https://github.com/dexpace/nodejs-sdk/issues/157),
[#162](https://github.com/dexpace/nodejs-sdk/issues/162)

A plugin is an object with a `name` and at least one of `onCall` (once per call, outside redirect and retry) and `onAttempt`
(every attempt, inside them). Redirect, retry, auth and logging are typed options. Plugins run in array order, first outermost.
Duplicate names throw, so factories should accept a `name` for the rare plugin that is installed twice.

**Rules for `next`.** A cancelled web stream reads as empty, not as an error, so mistakes here lose data silently. These rules
passed 6,000 randomised calls and five targeted cases without a silent empty body:

1. `next` throws once the plugin has returned.
2. A response the runtime discards is *errored*, not cancelled, so reading it later fails loudly.
3. When a plugin returns, branches still running are aborted, each through its own controller. Every other response it received
   is closed, unless its body is part of the result or already being read.
4. Every promise from `next` is marked as handled, so an abandoned branch cannot crash the process.
5. If the plugin throws, everything it received is closed.

**What belongs elsewhere.** A response cache, and anything else that must see the final request, is a transport wrapper. Transports
receive the same `ctx` as plugins, so a wrapper can see the call, hop and attempt.

**Rules for options.** `undefined` means "unchanged". `retry: false` means zero retries, which one call may override. Unknown
keys throw at run time. `with()` shares plugin instances and the event hub, and starts a new token cache only when `auth` changes.

*Not taken from Java:* `before`/`after` ordering and required plugins. No built-in Java plugin uses them. A wrong order is silent,
though, so a checked `before` list may be worth adding later.

### 3.3 Authentication

[#158](https://github.com/dexpace/nodejs-sdk/issues/158), [#129](https://github.com/dexpace/nodejs-sdk/issues/129),
[#159](https://github.com/dexpace/nodejs-sdk/issues/159), [#179](https://github.com/dexpace/nodejs-sdk/issues/179)

- `security` is the OpenAPI array as written, checked against the configured scheme names by the compiler, also in `with()`.
- `authenticate()` writes the credential. `onResponse()` sees every response and returns `true` to authenticate again and re-send,
  at most twice. Every scheme in the chosen alternative is asked, not only the first.
- A signer sets `signs: true` and always runs last.
- The token source receives `{scopes, signal}`. Tokens are cached per scope set.
- Basic credentials, and Digest after its first challenge, are sent up front.

SigV4 matched all 24 published test vectors and passed a localhost server that verifies with AWS's own library, on both transports.
DPoP proofs passed an independent verifier, with a new proof per attempt. With `onResponse`, ten calls against a server that
rotates its nonce took 11 sends; with a 401-only hook they took 20.

*Limit for signers:* the transport adds `Content-Type` from the body later, so a signer that covers it must set it first.

### 3.4 Calls and time

[#120](https://github.com/dexpace/nodejs-sdk/issues/120), [#121](https://github.com/dexpace/nodejs-sdk/issues/121),
[#160](https://github.com/dexpace/nodejs-sdk/issues/160), [#169](https://github.com/dexpace/nodejs-sdk/issues/169)

- One options object, `send(request, {signal, timeoutMs, ...})`, including per-call `headers`.
- `timeoutMs` covers the whole call until `send()` settles. The time left then also limits `json()`, `text()` and `bytes()`, but not
  direct reads of `body`, so downloads and event streams are not cut off.
- `attemptTimeoutMs` covers one transport send, not the token fetch before it.
- A call timeout is final. An attempt timeout can be retried. They are different error classes.
- The caller's signal stays live until the body ends. Hold it weakly: a response that is never read must not keep a listener on
  a signal that lives as long as the application.
- The time limit also has to cancel an error body that is still being read, not just stop waiting for it.

### 3.5 Requests and responses

[#183](https://github.com/dexpace/nodejs-sdk/issues/183), [#165](https://github.com/dexpace/nodejs-sdk/issues/165),
[#166](https://github.com/dexpace/nodejs-sdk/issues/166), [#198](https://github.com/dexpace/nodejs-sdk/issues/198)

- `send()` accepts a `Request`, a URL, or a literal: `{method, url, query, headers, json}`. The literal goes through the existing builder,
  so every check still applies. Relative URLs resolve against `baseUrl`.
- `response.json(schema)` replaces the nested decode call.
- `HttpStatusError` carries the headers and the request.
- HTTP errors throw by default, with a per-call opt-out. Without this, a 404 followed by `json(schema)` reports a validation error.
- `Paginator` takes a client and is directly iterable.

### 3.6 Retry

[#122](https://github.com/dexpace/nodejs-sdk/issues/122), [#133](https://github.com/dexpace/nodejs-sdk/issues/133),
[#140](https://github.com/dexpace/nodejs-sdk/issues/140), [#163](https://github.com/dexpace/nodejs-sdk/issues/163),
[#196](https://github.com/dexpace/nodejs-sdk/issues/196)

- `maxRetries` everywhere, counted for the whole call rather than per redirect hop.
- `maxRetryAfterMs`, 60 s by default. A longer server hint returns the response.
- `shouldRetry(attempt)` and `delay(attempt)`, where `undefined` means the default.
- `idempotencyHeader`, so that retry recognises a key under another name.
- When retries run out on a response, always return that response.

This is a medium-sized job, not a small one: today's retry engine reads the body before it chooses a delay and passes only an
attempt number to its override, so its loop has to be rewritten.

### 3.7 Observability

[#164](https://github.com/dexpace/nodejs-sdk/issues/164), [#127](https://github.com/dexpace/nodejs-sdk/issues/127),
[#134](https://github.com/dexpace/nodejs-sdk/issues/134), [#141](https://github.com/dexpace/nodejs-sdk/issues/141),
[#151](https://github.com/dexpace/nodejs-sdk/issues/151)

- One `logger` per client, and no global logger.
- Typed events per client. URLs are redacted and headers appear by name only. Mirroring to `node:diagnostics_channel` can follow later;
  events that plugins define are not mirrored unless asked for.
- Record response bodies as the caller reads them.
- Before release, either give `Tracer` the shape of OpenTelemetry's `startActiveSpan`, which the real tracer already satisfies, or stop
  exporting it. The metrics interfaces should not be exported.

## 4. What not to port

| Java feature | Why not in Node |
|---|---|
| Sync and async drivers, executors, schedulers, event-loop checks | There is one async stack |
| `fork`, `await`, `sleep`, `awaitCondition`, `onAbort` | Promises, timers and `AbortSignal` do this. Keep `Clock` for tests |
| `ContextPropagator`, MDC handling | `AsyncLocalStorage` does this |
| Separate request, response and failure hooks | They exist because Java hooks must not block. One middleware shape covers all three |
| `minSdkVersion` | `peerDependencies` does this, and a check would need a version parser in core |
| `sendSubrequest`, `detachedSideSender` | Passing `ctx.signal` binds a side request; leaving it out detaches it |
| `DateHeader`, per-status exception classes | A five-line plugin; `status` plus a mapping function |
| `OpenEnum`, `JsonField`, the raw JSON tree | `'a' \| 'b' \| (string & {})`, and `JSON.parse` output is already the tree |

## 5. The proposed API

Compiled as one unit under the repository's strict settings, together with the sample. Twelve misuses are rejected, each with an
error that names the mistake: among them a misspelt scheme, `auth` without a trusted origin, a plugin factory that was not called, a
plugin without a hook, and a client passed as a transport. Names are proposals.

```ts
interface HttpClient {                       // no close(): whoever made the transport closes it
  send(request: RequestInput, options?: CallOptions): Promise<Response>;
  with(change: ClientChange | ((parent: ResolvedClientOptions) => ClientChange)): HttpClient;
  asTransport(): Transport;
  describe(): readonly {readonly slot: string; readonly name: string}[];
  readonly events: EventHub;
}

interface Transport {
  execute(request: Request, ctx: CallContext): Promise<Response>;
  close?(): Promise<void>;
}

interface CallContext {
  readonly call: Call;                       // stable per send: id, options, signal, remainingMs(), isTrusted(url), emit()
  readonly hop: number;
  readonly attempt: number;
  readonly signal: AbortSignal;              // always present
}

type Next = (request: Request, init?: {readonly signal?: AbortSignal}) => Promise<Response>;
type Middleware = (request: Request, next: Next, ctx: CallContext) => Promise<Response>;
type Plugin = {readonly name: string} & ({onCall: Middleware; onAttempt?: Middleware} | {onCall?: Middleware; onAttempt: Middleware});

interface Authenticator {
  authenticate(request: Request, ctx: AuthContext): Request | Promise<Request>;
  onResponse?(sent: Request, response: Response, ctx: AuthContext): boolean | Promise<boolean>;
  readonly signs?: boolean;
  readonly secretQueryParameters?: readonly string[];
}
```

At the call site:

```ts
const client = createClient({
  transport: undiciTransport(),
  baseUrl: 'https://api.example.com',
  auth: {
    schemes: {
      petstore_auth: bearer(({scopes, signal}) => fetchToken(scopes, signal)),
      api_key: apiKey(key, {header: 'X-Api-Key'}),
    },
    security: [{petstore_auth: ['read:pets']}, {api_key: []}],
  },
  retry: {maxRetries: 4},
  plugins: [idempotencyKey()],
  logger,
});

const response = await client.send({method: 'POST', url: '/pets', json: {name: 'Rex'}}, {signal, timeoutMs: 5_000});
const pet = await response.json(Pet);

for await (const item of new Paginator({client, request: '/pets', strategy})) console.log(item.id);

const noRetry = client.with({retry: false});

// A complete third-party plugin.
const tenant = (id: string): Plugin => ({
  name: '@acme/tenant',
  onCall: (request, next) => next(request.withHeader('X-Tenant-Id', id)),
});
```

## 6. Differences from Java

Every port shares one specification, so each difference has a cost in shared tests and documentation. These are deliberate:

| Difference | Reason |
|---|---|
| Client credentials go only to listed origins | Carrying the trusted origin along could lose it, in every form tried |
| Safe-header list instead of a registry of secret names | A secret nobody registered would leak |
| A POST without a key is not retried after a 5xx | RFC 9110; Java has the same rule as an open question |
| The caller's signal covers the body | That is how `fetch` behaves |
| `onResponse` instead of a 401-only challenge hook | AWS signing and DPoP need it |
| Concurrent `next` | Hedging needs it, and there are no threads to confuse |
| Signers marked instead of registered last | A wrong order would fail silently |
| Events on the client instead of a `Monitor` plugin | The usual shape in Node |

The Java team may want the first, second and fifth for the same reasons.

## 7. Decisions for the maintainer

These have to be settled before the first publish:

| # | Question | Recommendation | Strongest argument against |
|---|---|---|---|
| D1 | Ship the new public API before the first publish, on the current engine? | **Yes** | It delays the release, and Java's version is only days old |
| D2 | Retry a POST that has no idempotency key? ([#122](https://github.com/dexpace/nodejs-sdk/issues/122)) | **Only if the server clearly did not process it:** the transport reports that nothing was sent, or the answer is 429. Otherwise require a key or `idempotent: true` on the call | OpenAI, Anthropic and Stripe do retry POST after a 503, against APIs they control |
| D3 | Off the trusted origins, keep only known-safe headers? ([#186](https://github.com/dexpace/nodejs-sdk/issues/186)) | **Yes** | A dropped header can change meaning: a lost `X-Dry-Run` runs for real. The body rule in 3.1 prevents the worst case |
| D4 | Should the caller's signal cover the response body? ([#121](https://github.com/dexpace/nodejs-sdk/issues/121)) | **Yes** | `AbortSignal.timeout()` passed as `signal` would cut off streams, as with `fetch` |
| D5 | Should HTTP errors throw by default? ([#198](https://github.com/dexpace/nodejs-sdk/issues/198)) | **Yes,** with a per-call opt-out, as ky, got and the API SDKs do | `fetch` and today's `send()` return the response |
| D6 | Must a client with `auth` list its trusted origins? ([#197](https://github.com/dexpace/nodejs-sdk/issues/197)) | **Yes** | One more line in the simplest example |
| D7 | Are Cloudflare Workers and browsers launch targets? ([#131](https://github.com/dexpace/nodejs-sdk/issues/131)) | **Needs your answer** | – |
| D8 | Raise the Node floor to 22.12? ([#172](https://github.com/dexpace/nodejs-sdk/issues/172)) | **Yes.** Node 20 is past end of life | Drops users still on Node 20 |

`docs/first-release.md` also lists `H10` and `H15` as due before the first version bump.

These can wait: updating the specification ([#173](https://github.com/dexpace/nodejs-sdk/issues/173)), renaming `Request` and `Response`
([#175](https://github.com/dexpace/nodejs-sdk/issues/175), possible later as aliases), the test kit, the allocation check and the new engine.

## 8. Plan

| Step | Content | Size |
|---|---|---|
| 1 | **Repair the safety net:** the assertions that cannot fail ([#177](https://github.com/dexpace/nodejs-sdk/issues/177)) and the Node 22 run ([#178](https://github.com/dexpace/nodejs-sdk/issues/178)) | S |
| 2 | **Bugs that need no design change**, critical and high first, including the small security fixes | S each |
| 3 | **Call and transport layer:** options object, timeouts, live signal, trust check, `execute(request, ctx)` | M |
| 4 | **Client layer:** `createClient`, plugins, `with()`, authenticators, retry options, request literals, `json()`, events | L |
| 5 | **Close the surface:** stop exporting stages, `PipelineBuilder`, `Runtime`, steps, contexts, `recovery/`, metrics and global slots. Port the petstore example and rewrite the guides | M |
| 6 | **Publish** | S |
| Later | Specification update, test kit, allocation check, and the new engine if there is a reason | – |

Step 1 comes first because the later steps rely on those tests. A retry engine changed to return the wrong response still passes all 49 of
its own tests today.

Some tests will have to change with their assertions, not just move: those that pin challenge-only Basic, re-sending a POST with a body, and
an abort leaving a delivered body alone. Each needs a deviation entry.

**Expect the estimates to be low.** By a reviewer's count, Java planned for roughly no net growth and its core about doubled. Much of that was
JVM-specific, and this plan avoids the engine, but the warning stands.

## 9. How this was checked, and what was not

Eight agents investigated one area each, and one reviewed the first draft. Five more then built against revision 1: the whole client
end to end, signers and plugins, application code, the trust rules, and the smaller alternative. The findings that changed this
document were reproduced again with separate scripts.

Not verified:

- The final API has been compiled. Its parts have run in three prototypes, not in one.
- The paginator, query-parameter and response rules in 3.1 are designed, not built.
- Signing was tested against published vectors and localhost servers, not against AWS or a real OAuth server.
- Most runs were on Node 22. Bun and Node 20 and 24 had spot checks only.
- Java's behaviour was read from its source and specification, not run.
