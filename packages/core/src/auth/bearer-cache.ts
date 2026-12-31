// SPDX-License-Identifier: MIT
// packages/core/src/auth/bearer-cache.ts
import {abortToSdkError} from '../cancellation.js';
import {defaultClock, type Clock} from '../config/clock.js';
import {invariant} from '../invariant.js';
import {TransportFailureError} from '../io/errors.js';
import {
  createAsyncScopedStore,
  type AsyncScopedStore,
} from '../observability/diagnostic-context.js';
import {getGlobalLogger} from '../observability/logger.js';
import {CancellationError} from '../seams/transport.js';
import {
  isBearerTokenExpired,
  type BearerToken,
  type TokenProvider,
} from './credential.js';
import {AuthResolutionError} from './errors.js';

/**
 * The value {@link InFlightFetch.evictionGeneration} carries when the in-flight fetch (if any)
 * came from the ordinary {@link BearerTokenCache.stamp} path. Never a real generation: the counter
 * only ever increments from 0, so no post-eviction fetch can collide with it.
 */
const NO_EVICTION_GENERATION = -1;

/**
 * Default upper bound on a single {@link TokenProvider} fetch before the cache aborts it, clears
 * the single-flight slot, and rejects waiting callers with a timeout {@link TransportFailureError}.
 *
 * @internal
 */
export const DEFAULT_BEARER_FETCH_TIMEOUT_MS = 30_000;

/**
 * Lazily allocated async-context store tracking every {@link BearerTokenCache} instance currently
 * executing its own {@link TokenProvider} in this async call tree.
 *
 * Confined to `diagnostic-context.ts`'s `createAsyncScopedStore` so `node:async_hooks` remains
 * isolated to that module, and allocated lazily so importing this module performs no work.
 */
let activeCachesStore:
  AsyncScopedStore<ReadonlySet<BearerTokenCache>> | undefined;

function getActiveCachesStore(): AsyncScopedStore<
  ReadonlySet<BearerTokenCache>
> {
  activeCachesStore ??= createAsyncScopedStore<ReadonlySet<BearerTokenCache>>();
  return activeCachesStore;
}

/**
 * AUTH-37's record half: a background refresh that failed is non-fatal, and is *logged*.
 *
 * Swallowed rather than re-raised for the reason stated at the call site -- a bare `void` leaves an
 * unhandled rejection that terminates the process under Node's default policy, asynchronously and
 * unattributable to any request, for a fault in caller-supplied `TokenProvider` code. The log is
 * what makes "continue" honest rather than silent.
 */
function warnRefreshFailed(error: unknown): void {
  try {
    getGlobalLogger()
      .atLevel('warning')
      .event('http.auth.bearerRefreshFailed')
      .cause(error)
      .emit();
  } catch {
    // OBS-20: logger failure must never fail the request -- and this one is not even on a request
    // path, so a throw here would be the detached rejection the catch above exists to prevent.
  }
}

/**
 * Optional configuration for {@link BearerTokenCache}.
 *
 * @internal
 */
export interface BearerTokenCacheOptions {
  /**
   * Maximum time in milliseconds a single token provider fetch may stay in flight before the cache
   * aborts it, clears the in-flight slot, and rejects waiting callers with a timeout error.
   *
   * @defaultValue {@link DEFAULT_BEARER_FETCH_TIMEOUT_MS} (30 000 ms)
   */
  readonly fetchTimeoutMs?: number | undefined;
  /**
   * Sleep primitive for scheduling the per-fetch deadline, injectable so tests drive timeout expiry
   * deterministically without waiting 30 real seconds.
   *
   * @defaultValue `defaultClock.sleep`
   */
  readonly sleep?: Clock['sleep'] | undefined;
}

/**
 * One token fetch's inputs.
 *
 * Bundled rather than passed positionally: `max-params` is 3, and
 * `docs/knowledge/harvested/function-design.md` requires an options object at three or more parameters anyway.
 *
 * @internal
 */
export interface BearerFetch {
  /** The token source (AUTH-11). */
  readonly provider: TokenProvider;
  /** AUTH-34's refresh margin: how long before expiry a token counts as expiring. */
  readonly marginMs: number;
  /**
   * The injected clock reading. Never `Date.now()` inside this class — see {@link
   * BearerTokenCache.startFetch}.
   */
  readonly nowMs: number;
  /**
   * The calling request's cancellation.
   *
   * It is NOT handed directly to the provider. A fetch reached through AUTH-34's single-flight
   * coalescing is shared by every caller that joined it, so cancelling it on one caller's signal
   * while another caller is still waiting would reject callers who never aborted. Instead each
   * caller races its own wait against its own signal ({@link awaitEntry}), and the cache's
   * fetch-scoped `AbortController` aborts only when the last waiting caller leaves or when the
   * default fetch timeout elapses.
   */
  readonly signal: AbortSignal | undefined;
}

/**
 * Live state for one single-flight provider invocation.
 *
 * Stored in {@link BearerTokenCache.inFlight} BEFORE `provider` runs so synchronous and
 * asynchronous re-entry both observe the live slot while the `AsyncLocalStorage` guard rejects
 * re-entry loudly.
 */
interface InFlightFetch {
  readonly controller: AbortController;
  readonly timerController: AbortController;
  readonly promise: Promise<BearerToken>;
  readonly generation: number;
  readonly evictionGeneration: number;
  readonly resolve: (token: BearerToken) => void;
  readonly reject: (reason: unknown) => void;
  waiters: number;
  background: boolean;
  settled: boolean;
}

function createInFlightFetch(
  generation: number,
  evictionGeneration: number,
  background: boolean,
): InFlightFetch {
  let resolve: ((token: BearerToken) => void) | undefined;
  let reject: ((reason: unknown) => void) | undefined;
  const promise = new Promise<BearerToken>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  invariant(
    resolve !== undefined && reject !== undefined,
    'Promise executor must assign resolve and reject synchronously',
  );
  // Attach a catch handler up front so abandoning an entry after all waiters leave (or a failed
  // background refresh under AUTH-37) never surfaces as an unhandled promise rejection.
  if (background) {
    void promise.catch((error: unknown) => {
      warnRefreshFailed(error);
    });
  } else {
    void promise.catch(() => undefined);
  }
  return {
    controller: new AbortController(),
    timerController: new AbortController(),
    promise,
    generation,
    evictionGeneration,
    resolve,
    reject,
    waiters: 0,
    background,
    settled: false,
  };
}

/**
 * Calls `provider` so that a SYNCHRONOUS failure reaches the async channel like every other provider
 * failure (AUTH-37, AUTH-38).
 *
 * An `async` wrapper, NOT `Promise.resolve().then(...)`: an async function body runs synchronously
 * up to its first `await`, so the provider is still invoked inside the active `AsyncLocalStorage`
 * scope and in the same tick as the `inFlight` assignment. Returning `provider(signal)` unawaited
 * is deliberate: `async` already converts any synchronous throw into a rejected promise.
 */
async function invokeProvider(
  provider: TokenProvider,
  signal: AbortSignal,
): Promise<BearerToken> {
  return provider(signal);
}

/**
 * Typed non-retryable error raised when a {@link TokenProvider} calls back into the same
 * {@link BearerTokenCache} (sync or async), naming the cycle and pointing to per-call `NO_AUTH`.
 */
function reentrantFetchError(): AuthResolutionError {
  return new AuthResolutionError(
    'token provider re-entered its own bearer token cache (authentication cycle); pass a per-call NO_AUTH requirement via RequestOptions.auth when fetching tokens through the same client, or use a separate client',
  );
}

/**
 * Awaits a shared {@link InFlightFetch} on behalf of one foreground caller, racing against that
 * caller's `signal` and tracking active waiters so the fetch aborts when the last waiter leaves
 * (AUTH-34).
 *
 * The abort listener is removed in `finally` on every exit so a long-lived caller signal never
 * accumulates stale listeners across sequential fetches.
 */
async function awaitEntry(
  entry: InFlightFetch,
  signal: AbortSignal | undefined,
  onLastWaiterLeft: (target: InFlightFetch) => void,
): Promise<BearerToken> {
  entry.waiters += 1;
  let released = false;
  const release = (aborted: boolean): void => {
    if (released) return;
    released = true;
    entry.waiters -= 1;
    if (aborted && entry.waiters === 0) onLastWaiterLeft(entry);
  };

  let onAbort: (() => void) | undefined;
  try {
    if (signal === undefined) return await entry.promise;
    // Re-check in case `provider()` synchronously aborted the caller's signal before returning.
    if (signal.aborted) {
      release(true);
      throw abortToSdkError(signal, signal.reason);
    }
    return await Promise.race([
      entry.promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = (): void => {
          // Reject the caller with its OWN mapped abort reason BEFORE releasing the shared fetch,
          // so `signal.reason` survives as `.cause` even when this is the last waiter.
          reject(abortToSdkError(signal, signal.reason));
          release(true);
        };
        signal.addEventListener('abort', onAbort, {once: true});
      }),
    ]);
  } finally {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
    release(false);
  }
}

/**
 * The single-flight, three-zone bearer token cache (AUTH-34, AUTH-35, AUTH-37).
 *
 * The async three-zone policy is shipped unconditionally. This port has one `Promise`-only pipeline
 * execution model (4c), so AUTH-34's "non-blocking hot-path read of a valid cached token" is the
 * fresh-zone branch of this same state machine, not a second stack — directly parallel to 5a's
 * one-retry-engine disposition of RETRY-28.
 *
 * Single-flight is a plain field, not a lock: `inFlight` is assigned BEFORE the provider is invoked,
 * with no `await` between the check and the assignment. An `AsyncLocalStorage` guard rejects both
 * synchronous and asynchronous re-entry into the same cache immediately with
 * {@link AuthResolutionError}, and each fetch owns an `AbortController` bounded by a default 30 s
 * timeout and cancelled when the last waiting caller leaves so a hung provider cannot disable the
 * client.
 *
 * One instance per configured {@link TokenProvider}; every test constructs its own.
 *
 * @internal
 */
export class BearerTokenCache {
  private readonly fetchTimeoutMs: number;
  private readonly sleep: Clock['sleep'];
  private cached: BearerToken | undefined;
  private inFlight: InFlightFetch | undefined;
  /**
   * Bumped by {@link BearerTokenCache.refreshPostEviction} to supersede every fetch already in
   * flight. A superseded fetch still resolves to its own caller, but must not publish its token into
   * `cached` or clear the newer fetch's `inFlight` slot — otherwise a pre-401 fetch resolving late
   * would re-cache exactly the token the server rejected, which is the outcome AUTH-37 forbids.
   */
  private generation = 0;

  constructor(options?: BearerTokenCacheOptions) {
    const timeoutMs =
      options?.fetchTimeoutMs ?? DEFAULT_BEARER_FETCH_TIMEOUT_MS;
    invariant(
      Number.isFinite(timeoutMs) && timeoutMs > 0,
      `BearerTokenCache fetchTimeoutMs must be a finite, positive duration, got ${String(timeoutMs)}`,
    );
    this.fetchTimeoutMs = timeoutMs;
    this.sleep =
      options?.sleep ?? ((ms, signal) => defaultClock.sleep(ms, signal));
  }

  /**
   * AUTH-34/AUTH-37's three zones: fresh (stamp, no refresh), expiring-but-valid (stamp the stale
   * token, refresh in the background), expired or missing (await a fresh single-flight fetch).
   *
   * @param fetchOptions - the provider, margin, injected clock reading, and call signal.
   * @returns the token to stamp.
   * @throws AuthResolutionError when the provider yields null or an already-expired token (AUTH-35),
   *   or when the provider re-enters this same cache.
   * @throws TransportFailureError when the provider exceeds the per-fetch timeout.
   */
  async stamp(fetchOptions: BearerFetch): Promise<BearerToken> {
    this.assertNotReentering();
    const {marginMs, nowMs, signal} = fetchOptions;
    if (this.cached !== undefined) {
      const expiring = isBearerTokenExpired(this.cached, nowMs, marginMs);
      if (!expiring) return this.cached; // fresh zone: stamp, no refresh
      const expired = isBearerTokenExpired(this.cached, nowMs, 0); // AUTH-35: no margin at fetch time
      if (!expired) {
        const stillValid = this.cached;
        // Expiring-but-valid zone (AUTH-37): return the still-valid token immediately and run the
        // refresh in the background, owned by the cache (so the triggering request's cancellation
        // does not abort it) while still bounded by the per-fetch timeout. Failures are logged via
        // `warnRefreshFailed` and never fail the in-flight request.
        this.acquireEntry(fetchOptions, NO_EVICTION_GENERATION, true);
        return stillValid;
      }
    }
    if (signal?.aborted === true) throw abortToSdkError(signal, signal.reason);
    const entry = this.acquireEntry(
      fetchOptions,
      NO_EVICTION_GENERATION,
      false,
    );
    return awaitEntry(entry, signal, target => {
      this.abandonIfUnused(target);
    });
  }

  /**
   * AUTH-37's post-eviction path: a fetch guaranteed to have STARTED after a 401 in this eviction
   * burst, never before one.
   *
   * Coalesces concurrent 401s onto one post-eviction fetch via {@link InFlightFetch.evictionGeneration}
   * while always superseding any pre-401 fetch.
   *
   * @param fetchOptions - the provider, margin, injected clock reading, and call signal.
   * @returns the freshly fetched token.
   * @throws AuthResolutionError when the provider yields null or an already-expired token (AUTH-35),
   *   or when the provider re-enters this same cache.
   * @throws TransportFailureError when the provider exceeds the per-fetch timeout.
   */
  // `async` for AUTH-38's uniform error model: this path runs caller-supplied provider code, and a
  // provider that fails BEFORE returning a promise would otherwise throw synchronously out of a
  // method whose declared return type is `Promise<BearerToken>`.
  async refreshPostEviction(fetchOptions: BearerFetch): Promise<BearerToken> {
    this.assertNotReentering();
    const {signal} = fetchOptions;
    if (signal?.aborted === true) throw abortToSdkError(signal, signal.reason);
    const entry = this.acquirePostEvictionEntry(fetchOptions);
    return awaitEntry(entry, signal, target => {
      this.abandonIfUnused(target);
    });
  }

  /**
   * AUTH-36: clears the cache only when the currently-cached token is the exact one that produced the
   * 401, matched on the stamped header value — so a token another in-flight request already refreshed
   * survives.
   *
   * @param rejectedHeaderValue - the `Authorization` value the rejected request carried.
   * @returns the cached token when it is NOT the rejected one (another request already refreshed it,
   *   so the retry should stamp this instead of fetching again), or `undefined` when the rejected
   *   token was evicted or nothing was cached.
   */
  evict(rejectedHeaderValue: string): BearerToken | undefined {
    if (this.cached === undefined) return undefined;
    if (`Bearer ${this.cached.token}` === rejectedHeaderValue) {
      this.cached = undefined;
      return undefined;
    }
    return this.cached;
  }

  private assertNotReentering(): void {
    if (getActiveCachesStore().get()?.has(this) === true) {
      throw reentrantFetchError();
    }
  }

  private acquireEntry(
    fetchOptions: BearerFetch,
    evictionGeneration: number,
    background: boolean,
  ): InFlightFetch {
    if (this.inFlight !== undefined) {
      if (background && !this.inFlight.background) {
        this.inFlight.background = true;
        void this.inFlight.promise.catch((error: unknown) => {
          warnRefreshFailed(error);
        });
      }
      return this.inFlight;
    }
    return this.startFetch(fetchOptions, evictionGeneration, background);
  }

  private acquirePostEvictionEntry(fetchOptions: BearerFetch): InFlightFetch {
    const current = this.inFlight;
    if (current?.evictionGeneration === this.generation) {
      // Another 401 in this same burst already started a post-eviction fetch: join it (AUTH-34).
      return current;
    }
    this.generation += 1; // supersede every fetch already in flight
    this.inFlight = undefined; // drop the pre-401 fetch's claim on the slot before starting a new one
    return this.startFetch(fetchOptions, this.generation, false);
  }

  /**
   * Starts a fresh single-flight fetch.
   *
   * `this.inFlight` is assigned BEFORE invoking `provider` so any synchronous or asynchronous
   * observer sees the slot occupied immediately, while `activeCachesStore` catches re-entry into
   * this cache before it can recurse or wait on its own slot.
   */
  private startFetch(
    fetchOptions: BearerFetch,
    evictionGeneration: number,
    background: boolean,
  ): InFlightFetch {
    const entry = createInFlightFetch(
      this.generation,
      evictionGeneration,
      background,
    );
    this.inFlight = entry;
    this.driveProvider(entry, fetchOptions);
    if (!entry.settled) this.armTimeout(entry);
    return entry;
  }

  private driveProvider(entry: InFlightFetch, fetchOptions: BearerFetch): void {
    const store = getActiveCachesStore();
    const nextActive = new Set(store.get());
    nextActive.add(this);
    const raw = store.run(nextActive, () =>
      invokeProvider(fetchOptions.provider, entry.controller.signal),
    );
    void raw.then(
      (token: BearerToken | null | undefined) => {
        this.settleSuccess(entry, token, fetchOptions.nowMs);
      },
      (error: unknown) => {
        this.settleFailure(entry, error);
      },
    );
  }

  private armTimeout(entry: InFlightFetch): void {
    void this.sleep(this.fetchTimeoutMs, entry.timerController.signal).then(
      () => {
        if (entry.settled || entry.timerController.signal.aborted) return;
        entry.settled = true;
        if (this.inFlight === entry) this.inFlight = undefined;
        const message = `bearer token fetch timed out after ${String(this.fetchTimeoutMs)}ms`;
        const timeoutReason = new DOMException(message, 'TimeoutError');
        try {
          entry.controller.abort(timeoutReason);
        } finally {
          entry.reject(
            new TransportFailureError(message, {cause: timeoutReason}),
          );
        }
      },
      () => undefined,
    );
  }

  private abandonIfUnused(entry: InFlightFetch): void {
    if (entry.settled || entry.background || entry.waiters > 0) return;
    entry.settled = true;
    if (this.inFlight === entry) this.inFlight = undefined;
    entry.timerController.abort();
    try {
      entry.controller.abort();
    } finally {
      entry.reject(new CancellationError('bearer token fetch cancelled'));
    }
  }

  private settleSuccess(
    entry: InFlightFetch,
    token: BearerToken | null | undefined,
    nowMs: number,
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.timerController.abort();
    if (this.inFlight === entry) this.inFlight = undefined;
    // `token` is widened at this ONE boundary on purpose so AUTH-35's runtime guard catches a
    // plain-JS provider returning null/undefined without tripping `no-unnecessary-condition`.
    if (
      token === null ||
      token === undefined ||
      isBearerTokenExpired(token, nowMs, 0)
    ) {
      entry.reject(
        new AuthResolutionError(
          'token provider returned a null or already-expired token',
        ),
      );
      return;
    }
    if (entry.generation === this.generation) this.cached = token;
    entry.resolve(token);
  }

  private settleFailure(entry: InFlightFetch, error: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.timerController.abort();
    if (this.inFlight === entry) this.inFlight = undefined;
    entry.reject(error);
  }
}
