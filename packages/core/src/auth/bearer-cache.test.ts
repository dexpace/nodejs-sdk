// SPDX-License-Identifier: MIT
// packages/core/src/auth/bearer-cache.test.ts
// Exercises: XCUT-12 (hot-path credential-cache reads take no lock while valid, and refresh is
// single-flight under a lock scoped to THIS cache -- the concurrent-coalescing tests below are the
// SHOULD's conformance clause: "race N threads on an expiring token; assert exactly one fetch"),
// AUTH-34 (fresh-zone hot-path read, no refresh), AUTH-35 (null/expired provider result -- including
// a token that expires while a slow fetch is in flight -- throws and is never cached; a rejecting
// provider propagates and is never cached), AUTH-37 (expiring-but-valid zone: stale value returned,
// background refresh fired, a FAILED background refresh is non-fatal, logged, never an unhandled
// rejection, and pauses retries for 3 s instead of hammering the provider; expired/missing zone:
// single-flight await, concurrent callers coalesce to exactly one provider invocation; the
// post-eviction path (`refreshPostEviction`) fetches genuinely fresh, while concurrent
// post-eviction refreshes still coalesce onto ONE fetch), AUTH-36 (eviction matched on the stamped
// header value; the survivor is returned so the preservation clause is observable), AUTH-11 (a
// provider error propagates through the async channel and is never cached), AUTH-38 (a provider
// that fails SYNCHRONOUSLY still reaches the async channel, so a background refresh stays non-fatal
// and refreshPostEviction never throws synchronously), AUTH-34's cancellation shape (the shared
// fetch carries no caller signal; each caller races its own, and a long-lived signal reused across
// many fetches does not accumulate abort listeners).
//
// Every clock below is injected into `BearerTokenCache`, and the cache evaluates expiry and
// cooldowns against that SAME injected clock -- so `expiresAt` values are small synthetic epochs,
// not wall-clock instants. A cache that reached for `Date.now()` internally would reject every one
// of these tokens.
import {describe, expect, test} from 'bun:test';
import type {Clock} from '../config/clock.js';
import {BearerTokenCache, type BearerFetch} from './bearer-cache.js';
import {
  createBearerToken,
  type BearerToken,
  type TokenProvider,
} from './credential.js';
import {AuthResolutionError} from './errors.js';

function fakeClock(initialMs = 0): {
  readonly clock: Pick<Clock, 'now'>;
  set: (ms: number) => void;
  advance: (deltaMs: number) => void;
} {
  let current = initialMs;
  return {
    clock: {now: () => current},
    set: (ms: number) => {
      current = ms;
    },
    advance: (deltaMs: number) => {
      current += deltaMs;
    },
  };
}

function providerReturning(token: ReturnType<typeof createBearerToken>): {
  provider: TokenProvider;
  callCount: () => number;
} {
  let invocations = 0;
  const provider: TokenProvider = () => {
    invocations += 1;
    return Promise.resolve(token);
  };
  return {provider, callCount: () => invocations};
}

/** Fails the test if invoked. Used to assert a path did NOT reach the provider. */
function unexpectedProvider(why: string): TokenProvider {
  return () => Promise.reject(new Error(`provider must not be called: ${why}`));
}

/** The fetch parameters are bundled (`BearerFetch`); this keeps the call sites readable. */
function fetchWith(provider: TokenProvider, marginMs: number): BearerFetch {
  return {provider, marginMs, signal: undefined};
}

/**
 * A macrotask boundary -- not a fixed number of microtask hops -- so a fire-and-forget refresh's whole
 * then/finally chain has drained regardless of how many ticks it takes.
 */
function drainMacrotask(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

/**
 * Captures a rejection reason. `expect(...).rejects` is typed as returning `void` under this runner's
 * type definitions, so awaiting it trips `@typescript-eslint/await-thenable`; this helper keeps the
 * assertion honest without a lint suppression. Same shape 5a's and 5b's step suites settled on.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('BearerTokenCache: the fresh and expiring zones (AUTH-34/AUTH-37)', () => {
  test('a fresh cached token is returned without invoking the provider (AUTH-34)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    const fresh = providerReturning(createBearerToken('t1', 10_000));
    await cache.stamp(fetchWith(fresh.provider, 1000)); // primes the cache
    // nowMs=0, expiresAt=10000, margin=1000 -- not expiring.
    const result = await cache.stamp(
      fetchWith(unexpectedProvider('the cached token is still fresh'), 1000),
    );
    expect(result.token).toBe('t1');
    expect(fresh.callCount()).toBe(1);
  });

  test('a token with no expiry is always in the fresh zone (AUTH-10/AUTH-34)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(providerReturning(createBearerToken('forever')).provider, 0),
    );
    time.set(Number.MAX_SAFE_INTEGER);
    const result = await cache.stamp(
      fetchWith(
        unexpectedProvider('a token with no expiry never expires locally'),
        60_000,
      ),
    );
    expect(result.token).toBe('forever');
  });

  test('expiring-but-valid: returns the stale token AND fires a background refresh (AUTH-37)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    const initial = providerReturning(createBearerToken('t1', 1000));
    // primes: expiresAt=1000, nowMs=0, margin=500 -- not yet expiring
    await cache.stamp(fetchWith(initial.provider, 500));

    const refreshed = providerReturning(createBearerToken('t2', 5000));
    // nowMs=900: expiring (900+500 > 1000) but not expired (900 > 1000 is false)
    time.set(900);
    const result = await cache.stamp(fetchWith(refreshed.provider, 500));
    expect(result.token).toBe('t1'); // stale value returned immediately
    await drainMacrotask();
    const after = await cache.stamp(
      fetchWith(unexpectedProvider('the refresh already cached t2'), 500),
    );
    expect(after.token).toBe('t2');
  });
});

describe('BearerTokenCache: the expired/missing zone (AUTH-37)', () => {
  test('expired/missing: awaits a fresh fetch', async () => {
    const time = fakeClock(5000);
    const cache = new BearerTokenCache(time.clock);
    // The FETCHED token must itself be valid at the injected clock -- a provider handing back an
    // already-expired token is AUTH-35's rejection case, covered separately below.
    const {provider, callCount} = providerReturning(
      createBearerToken('t1', 10_000),
    );
    const result = await cache.stamp(fetchWith(provider, 0)); // nothing cached
    expect(result.token).toBe('t1');
    expect(callCount()).toBe(1);
  });

  test('an EXPIRED cached token awaits a fresh fetch rather than being stamped (AUTH-37)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(providerReturning(createBearerToken('t1', 1000)).provider, 0),
    );
    const {provider, callCount} = providerReturning(
      createBearerToken('t2', 9000),
    );
    time.set(5000); // t1 expired at 1000
    const result = await cache.stamp(fetchWith(provider, 0));
    expect(result.token).toBe('t2');
    expect(callCount()).toBe(1);
  });
});

describe('BearerTokenCache: a failed background refresh is non-fatal (AUTH-37)', () => {
  test('a FAILING background refresh is non-fatal and never becomes an unhandled rejection (AUTH-37)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(providerReturning(createBearerToken('t1', 1000)).provider, 500),
    );

    const failing: TokenProvider = () =>
      Promise.reject(new Error('refresh backend down'));
    // Expiring-but-valid: stamps t1, refresh fails in the background.
    time.set(900);
    const result = await cache.stamp(fetchWith(failing, 500));
    // The still-valid token was already stamped -- the failure changes nothing.
    expect(result.token).toBe('t1');

    // Drain past the fire-and-forget chain; an unhandled rejection would surface here.
    await drainMacrotask();

    // t1 is still cached and still served -- a failed refresh must not evict what it failed to replace.
    const after = await cache.stamp(
      fetchWith(
        unexpectedProvider('t1 is still cached and still valid at this nowMs'),
        0,
      ),
    );
    expect(after.token).toBe('t1');
  });

  test("AUTH-37's LOG half: the swallowed refresh failure reaches the global logger", async () => {
    const {createLogger, setGlobalLogger, NOOP_LOGGER} =
      await import('../observability/logger.js');
    const events: Map<string, unknown>[] = [];
    setGlobalLogger(
      createLogger((_level, fields) => {
        events.push(new Map(fields));
      }),
    );

    try {
      const time = fakeClock(0);
      const cache = new BearerTokenCache(time.clock);
      await cache.stamp(
        fetchWith(
          providerReturning(createBearerToken('t1', 1000)).provider,
          500,
        ),
      );
      const failing: TokenProvider = () =>
        Promise.reject(new Error('refresh backend down'));
      time.set(900);
      await cache.stamp(fetchWith(failing, 500));
      await drainMacrotask();

      const refreshFailures = events.filter(
        e => e.get('event') === 'http.auth.bearerRefreshFailed',
      );
      expect(refreshFailures).toHaveLength(1);
      expect(String(refreshFailures[0]?.get('cause'))).toContain(
        'refresh backend down',
      );
    } finally {
      setGlobalLogger(NOOP_LOGGER);
    }
  });
});

describe('BearerTokenCache: single-flight and cancellation (AUTH-11/AUTH-34)', () => {
  test('concurrent expired/missing callers coalesce to exactly one provider invocation (single-flight)', async () => {
    let resolveProvider:
      ((token: ReturnType<typeof createBearerToken>) => void) | undefined;
    let invocations = 0;
    const provider: TokenProvider = () => {
      invocations += 1;
      return new Promise(resolve => {
        resolveProvider = resolve;
      });
    };
    const cache = new BearerTokenCache(fakeClock(0).clock);

    const first = cache.stamp(fetchWith(provider, 0));
    const second = cache.stamp(fetchWith(provider, 0));
    expect(invocations).toBe(1); // the second caller coalesced onto the first's in-flight fetch

    resolveProvider?.(createBearerToken('t1', 10_000));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.token).toBe('t1');
    expect(secondResult.token).toBe('t1');
  });
});

describe('BearerTokenCache: cancellation is per-caller, not per-fetch (AUTH-34)', () => {
  // A coalesced fetch is owned by no single call, so it carries no caller signal. That is structural
  // rather than asserted: `TokenProvider` is `() => Promise<BearerToken>` and has no parameter to
  // populate. What IS asserted below is the behaviour that replaces it -- each caller races its own
  // wait against its own signal.
  test("an aborting caller stops waiting without cancelling a coalesced caller's fetch", async () => {
    let resolveProvider:
      ((token: ReturnType<typeof createBearerToken>) => void) | undefined;
    let invocations = 0;
    const provider: TokenProvider = () => {
      invocations += 1;
      return new Promise(resolve => {
        resolveProvider = resolve;
      });
    };
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const controller = new AbortController();

    const aborting = cache.stamp({
      provider,
      marginMs: 0,
      signal: controller.signal,
    });
    const patient = cache.stamp(fetchWith(provider, 0)); // no signal at all
    expect(invocations).toBe(1);

    const givenUp = new Error('caller A gave up');
    controller.abort(givenUp);
    // N1/XCUT-1: the SDK's own terminal type, with the caller's reason kept as the cause.
    const {CancellationError} = await import('../seams/transport.js');
    const abortRejection = (await rejectionOf(aborting)) as Error;
    expect(abortRejection).toBeInstanceOf(CancellationError);
    expect(abortRejection.cause).toBe(givenUp);

    // The shared fetch was never cancelled, so B still gets its token.
    resolveProvider?.(createBearerToken('t1', 10_000));
    expect((await patient).token).toBe('t1');
    expect(invocations).toBe(1);
  });

  test('a caller whose signal is already aborted rejects without starting a fetch', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const controller = new AbortController();
    controller.abort(new Error('already gone'));

    const rejected = await rejectionOf(
      cache.stamp({
        provider: unexpectedProvider('the caller had already aborted'),
        marginMs: 0,
        signal: controller.signal,
      }),
    );

    const {CancellationError} = await import('../seams/transport.js');
    expect(rejected as Error).toBeInstanceOf(CancellationError);
    expect((rejected as Error).cause).toHaveProperty('message', 'already gone');
  });
});

describe('BearerTokenCache: a signal outliving many fetches (AUTH-34)', () => {
  test('a long-lived signal driving many sequential fetches still aborts exactly one waiter', async () => {
    // `raceAbort` attaches an abort listener per WAIT and removes it in a `finally`. Without that
    // removal a caller signal that outlives many token fetches -- one request driving a long
    // paginated sweep, say -- accumulates one dead listener per fetch until Node's
    // MaxListenersExceededWarning fires. The listener COUNT is asserted directly in
    // `tests/node-conformance/auth.test.mjs`, where `node:events`' `getEventListeners` is available;
    // this is the behavioural half, on Bun: after many settled fetches the signal must still drive
    // exactly the one waiter outstanding when it fires, not a backlog of stale ones.
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const controller = new AbortController();
    let rejections = 0;
    for (let round = 0; round < 8; round += 1) {
      const {provider} = providerReturning(
        createBearerToken(`t${String(round)}`, 10_000),
      );
      await cache.stamp({
        provider,
        marginMs: 0,
        signal: controller.signal,
      });
      cache.evict(`Bearer t${String(round)}`); // force the next round back into the fetch path
    }

    let release: ((token: BearerToken) => void) | undefined;
    const parked = cache.stamp({
      provider: () =>
        new Promise<BearerToken>(resolve => {
          release = resolve;
        }),
      marginMs: 0,
      signal: controller.signal,
    });
    controller.abort(new Error('the sweep was cancelled'));
    if ((await rejectionOf(parked)) !== undefined) rejections += 1;

    expect(rejections).toBe(1);
    release?.(createBearerToken('unused', 10_000));
  });
});

describe('BearerTokenCache: a provider that fails SYNCHRONOUSLY (AUTH-37/AUTH-38)', () => {
  // `TokenProvider` is caller-supplied and its declared return type is a promise, but a plain-JS
  // provider can throw before returning one -- the same boundary AUTH-35's `null` guard distrusts.
  const syncThrowing: TokenProvider = () => {
    throw new Error('provider exploded synchronously');
  };

  test('a failed BACKGROUND refresh stays non-fatal: the valid token is still stamped (AUTH-37)', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    const {provider} = providerReturning(createBearerToken('t1', 1000));
    await cache.stamp(fetchWith(provider, 0)); // primes the cache

    // nowMs=900, margin=200 -> expiring-but-valid. AUTH-37: stamp the stale token, refresh in the
    // background, and the background failure MUST NOT fail this request. A bare `provider()` call
    // threw straight out of `stamp` here, past the `void ... .catch(...)` that had not been attached
    // yet, rejecting a request that had a perfectly good token to send.
    time.set(900);
    const stamped = await cache.stamp(fetchWith(syncThrowing, 200));

    expect(stamped.token).toBe('t1');
  });

  test('refreshPostEviction rejects rather than throwing synchronously (AUTH-38)', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);

    const rejected = await rejectionOf(
      cache.refreshPostEviction(fetchWith(syncThrowing, 0)),
    );

    expect(rejected as Error).toHaveProperty(
      'message',
      'provider exploded synchronously',
    );
  });

  test('stamp rejects rather than throwing synchronously on the expired/missing path', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);

    const rejected = await rejectionOf(cache.stamp(fetchWith(syncThrowing, 0)));

    expect(rejected as Error).toHaveProperty(
      'message',
      'provider exploded synchronously',
    );
  });
});

describe('BearerTokenCache: provider failure handling (AUTH-11/AUTH-35)', () => {
  test('a null provider result throws AuthResolutionError (AUTH-35)', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    // A plain-JS caller can hand back null regardless of TokenProvider's non-nullable return type;
    // AUTH-35 requires a RUNTIME guard, so the cast is the point of the test, not a workaround.
    const nullish = (() => Promise.resolve(null)) as unknown as TokenProvider;
    expect(
      await rejectionOf(cache.stamp(fetchWith(nullish, 0))),
    ).toBeInstanceOf(AuthResolutionError);
  });

  test('an already-expired provider result throws and is never cached (AUTH-35)', async () => {
    const cache = new BearerTokenCache(fakeClock(1000).clock);
    const alreadyExpired: TokenProvider = () =>
      Promise.resolve(createBearerToken('t1', -1)); // expiresAt in the past
    expect(
      await rejectionOf(cache.stamp(fetchWith(alreadyExpired, 0))),
    ).toBeInstanceOf(AuthResolutionError);

    const {provider: recovers, callCount} = providerReturning(
      createBearerToken('t2', 10_000),
    );
    const result = await cache.stamp(fetchWith(recovers, 0));
    expect(result.token).toBe('t2');
    // The earlier rejection left nothing cached to short-circuit this call.
    expect(callCount()).toBe(1);
  });

  test('a rejecting provider propagates and is never cached (AUTH-11)', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const boom = new Error('network down');
    const failing: TokenProvider = () => Promise.reject(boom);
    expect(await rejectionOf(cache.stamp(fetchWith(failing, 0)))).toBe(boom);

    const {provider: recovers} = providerReturning(
      createBearerToken('t1', 10_000),
    );
    const result = await cache.stamp(fetchWith(recovers, 0));
    expect(result.token).toBe('t1'); // no stale rejection cached -- this call fetches cleanly
  });
});

describe('BearerTokenCache: refreshPostEviction supersedes a pre-401 fetch (AUTH-37)', () => {
  test('does NOT coalesce onto a fetch that was already in flight', async () => {
    // The exact hazard: a background refresh started BEFORE the 401 came back. AUTH-11 permits a
    // provider that caches internally, so that older fetch can resolve to the very token the server
    // rejected. A `stamp()` here would coalesce onto it and re-send the rejected token.
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const resolvers: ((token: ReturnType<typeof createBearerToken>) => void)[] =
      [];
    let invocations = 0;
    const provider: TokenProvider = () => {
      invocations += 1;
      return new Promise(resolve => {
        resolvers.push(resolve);
      });
    };

    const stale = cache.stamp(fetchWith(provider, 0)); // starts fetch #1 and parks it in flight
    expect(invocations).toBe(1);

    const fresh = cache.refreshPostEviction(fetchWith(provider, 0));
    expect(invocations).toBe(2); // a SECOND provider call, not a handle on the first

    resolvers[0]?.(createBearerToken('rejected-token', 10_000));
    resolvers[1]?.(createBearerToken('genuinely-fresh', 10_000));
    await stale;
    expect((await fresh).token).toBe('genuinely-fresh');
  });

  test('a superseded fetch resolving LAST still cannot re-cache the rejected token', async () => {
    // Same hazard, opposite resolution order -- the one a generation-less cache gets wrong: the
    // pre-401 fetch settles after the fresh one and would otherwise overwrite it.
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const resolvers: ((token: ReturnType<typeof createBearerToken>) => void)[] =
      [];
    const provider: TokenProvider = () =>
      new Promise(resolve => {
        resolvers.push(resolve);
      });

    const stale = cache.stamp(fetchWith(provider, 0));
    const fresh = cache.refreshPostEviction(fetchWith(provider, 0));

    resolvers[1]?.(createBearerToken('genuinely-fresh', 10_000));
    await fresh;
    resolvers[0]?.(createBearerToken('rejected-token', 10_000));
    await stale;
    await drainMacrotask();

    const served = await cache.stamp(
      fetchWith(unexpectedProvider('the fresh token is cached and valid'), 0),
    );
    expect(served.token).toBe('genuinely-fresh');
  });
});

describe('BearerTokenCache: refreshPostEviction caches and re-drives (AUTH-36/AUTH-37)', () => {
  test('the EVICTION path supersedes a pre-401 fetch that resolves late', async () => {
    // The sibling above drives `stamp` + `refreshPostEviction` directly. This one goes through AUTH-36's
    // actual 401 sequence -- evict, then refreshPostEviction -- with the pre-401 background fetch resolving
    // to exactly the token the server rejected, which AUTH-11 expressly permits a
    // internally-caching provider to do.
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    let releasePreFetch: (() => void) | undefined;
    const slow: TokenProvider = () =>
      new Promise(resolve => {
        releasePreFetch = () => {
          resolve(createBearerToken('rejected-token', 10_000));
        };
      });

    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('rejected-token', 1000)).provider,
        0,
      ),
    );
    time.set(900);
    await cache.stamp(fetchWith(slow, 200)); // parks a pre-401 background fetch in flight

    expect(cache.evict('Bearer rejected-token')).toBeUndefined();
    const fresh = await cache.refreshPostEviction(
      fetchWith(
        providerReturning(createBearerToken('genuinely-fresh', 100_000))
          .provider,
        0,
      ),
    );
    expect(fresh.token).toBe('genuinely-fresh');

    releasePreFetch?.();
    await drainMacrotask();

    time.set(1000);
    const served = await cache.stamp(
      fetchWith(
        unexpectedProvider('the post-eviction token is cached and valid'),
        0,
      ),
    );
    expect(served.token).toBe('genuinely-fresh');
  });

  test('caches its result like any other fetch', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const {provider, callCount} = providerReturning(
      createBearerToken('t1', 10_000),
    );
    await cache.refreshPostEviction(fetchWith(provider, 0));
    const again = await cache.stamp(
      fetchWith(
        unexpectedProvider('refreshPostEviction() populated the cache'),
        0,
      ),
    );
    expect(again.token).toBe('t1');
    expect(callCount()).toBe(1);
  });
});

describe('BearerTokenCache: a 401 burst coalesces (AUTH-34/AUTH-37)', () => {
  test('N concurrent post-eviction refreshes share ONE provider fetch, not N', async () => {
    // A server-side revocation 401s every in-flight request at once. Superseding the pre-401 fetch is
    // required (AUTH-37), but starting one provider call per 401 is the thundering herd AUTH-34's
    // "at most one provider fetch" clause forbids.
    const cache = new BearerTokenCache(fakeClock(0).clock);
    let calls = 0;
    let release: ((token: BearerToken) => void) | undefined;
    const provider = (): Promise<BearerToken> => {
      calls += 1;
      return new Promise<BearerToken>(resolve => {
        release = resolve;
      });
    };

    const burst = [
      cache.refreshPostEviction(fetchWith(provider, 0)),
      cache.refreshPostEviction(fetchWith(provider, 0)),
      cache.refreshPostEviction(fetchWith(provider, 0)),
      cache.refreshPostEviction(fetchWith(provider, 0)),
    ];
    release?.(createBearerToken('fresh', 10_000));
    const tokens = await Promise.all(burst);

    expect(calls).toBe(1);
    expect(tokens.map(token => token.token)).toEqual([
      'fresh',
      'fresh',
      'fresh',
      'fresh',
    ]);
  });

  test('a LATER 401 still supersedes: it does not join the settled burst fetch', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    const first = providerReturning(createBearerToken('t1', 10_000));
    await cache.refreshPostEviction(fetchWith(first.provider, 0));
    const second = providerReturning(createBearerToken('t2', 10_000));

    const result = await cache.refreshPostEviction(
      fetchWith(second.provider, 0),
    );

    expect(result.token).toBe('t2');
    expect(second.callCount()).toBe(1);
  });

  test('a stamp()-driven fetch sitting at the current generation is NOT joined by refreshPostEviction', async () => {
    // The guard is `inFlightEvictionGeneration`, not the generation counter alone: an ordinary
    // single-flight fetch must still be superseded, or a pre-401 fetch could hand back the very token
    // the server just rejected (AUTH-37).
    const cache = new BearerTokenCache(fakeClock(0).clock);
    let release: ((token: BearerToken) => void) | undefined;
    const stale = (): Promise<BearerToken> =>
      new Promise<BearerToken>(resolve => {
        release = resolve;
      });
    const pending = cache.stamp(fetchWith(stale, 0));

    const fresh = providerReturning(createBearerToken('fresh', 10_000));
    const result = await cache.refreshPostEviction(
      fetchWith(fresh.provider, 0),
    );

    expect(result.token).toBe('fresh');
    expect(fresh.callCount()).toBe(1);
    release?.(createBearerToken('rejected', 10_000));
    await pending;
  });
});

describe('BearerTokenCache: evict (AUTH-36)', () => {
  test('evicts only when the header value matches the exact cached token', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    await cache.stamp(
      fetchWith(providerReturning(createBearerToken('t1', 10_000)).provider, 0),
    );
    // The survivor is RETURNED, which is what makes AUTH-36's "preserving a token another request
    // already refreshed" observable rather than a no-op the next fetch overwrites.
    expect(cache.evict('Bearer some-other-token')?.token).toBe('t1');
    const result = await cache.stamp(
      fetchWith(
        unexpectedProvider('a non-matching evict() must not clear the cache'),
        0,
      ),
    );
    expect(result.token).toBe('t1');
  });

  test('a matching evict() forces the next call to refetch', async () => {
    const cache = new BearerTokenCache(fakeClock(0).clock);
    await cache.stamp(
      fetchWith(providerReturning(createBearerToken('t1', 10_000)).provider, 0),
    );
    expect(cache.evict('Bearer t1')).toBeUndefined();
    const {provider, callCount} = providerReturning(
      createBearerToken('t2', 10_000),
    );
    const result = await cache.stamp(fetchWith(provider, 0));
    expect(result.token).toBe('t2');
    expect(callCount()).toBe(1);
  });

  test('is a no-op returning undefined when nothing is cached', () => {
    expect(new BearerTokenCache().evict('Bearer anything')).toBeUndefined();
  });
});

describe('BearerTokenCache: failed refresh cooldown (AUTH-37)', () => {
  test('100 expiring-zone calls within 3 s of a failed refresh invoke the provider once', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    let failures = 0;
    const failing: TokenProvider = () => {
      failures += 1;
      return Promise.reject(new Error('idp down'));
    };

    for (let i = 0; i < 100; i += 1) {
      time.set(35_000 + i * 20); // spans 35_000..36_980 (< 3 s after first failure at 35_000)
      const stamped = await cache.stamp(fetchWith(failing, 30_000));
      expect(stamped.token).toBe('t1');
      await drainMacrotask();
    }

    expect(failures).toBe(1);
  });

  test('brackets the exact 3 s cooldown boundary and retries once 3 s has elapsed', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    let calls = 0;
    const failing: TokenProvider = () => {
      calls += 1;
      return Promise.reject(new Error('idp down'));
    };
    time.set(35_000);
    await cache.stamp(fetchWith(failing, 30_000));
    await drainMacrotask();
    expect(calls).toBe(1);

    time.set(37_999); // 2,999 ms after failure: still in cooldown
    await cache.stamp(
      fetchWith(unexpectedProvider('still in cooldown'), 30_000),
    );
    await drainMacrotask();

    time.set(38_000); // exactly 3,000 ms after failure: cooldown elapsed
    const recovered = providerReturning(createBearerToken('t2', 120_000));
    const stale = await cache.stamp(fetchWith(recovered.provider, 30_000));
    expect(stale.token).toBe('t1');
    await drainMacrotask();
    expect(recovered.callCount()).toBe(1);

    const fresh = await cache.stamp(
      fetchWith(unexpectedProvider('t2 is cached and fresh'), 30_000),
    );
    expect(fresh.token).toBe('t2');
  });
});

describe('BearerTokenCache: cooldown timing and edge cases (AUTH-37)', () => {
  test('measures cooldown from when a slow failing refresh settles, not when it started', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    let rejectSlow: ((error: Error) => void) | undefined;
    let slowCalls = 0;
    const slowFailing: TokenProvider = () => {
      slowCalls += 1;
      return new Promise<BearerToken>((_resolve, reject) => {
        rejectSlow = reject;
      });
    };

    time.set(35_000);
    await cache.stamp(fetchWith(slowFailing, 30_000)); // starts slow refresh
    time.set(37_000);
    await cache.stamp(fetchWith(slowFailing, 30_000)); // coalesced while in flight
    expect(slowCalls).toBe(1);

    time.set(40_000);
    rejectSlow?.(new Error('timed out after 5 s'));
    await drainMacrotask();

    time.set(42_999); // 2,999 ms after settlement at 40_000
    await cache.stamp(
      fetchWith(unexpectedProvider('cooldown anchored at 40_000'), 30_000),
    );
    await drainMacrotask();

    time.set(43_000); // 3,000 ms after settlement
    const recovered = providerReturning(createBearerToken('t2', 120_000));
    await cache.stamp(fetchWith(recovered.provider, 30_000));
    await drainMacrotask();
    expect(recovered.callCount()).toBe(1);
  });

  test('a backward wall-clock jump does not wedge the cache in cooldown', async () => {
    const time = fakeClock(100_000);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 160_000)).provider,
        30_000,
      ),
    );

    time.set(140_000);
    await cache.stamp(
      fetchWith(() => Promise.reject(new Error('idp down')), 30_000),
    );
    await drainMacrotask();

    // Wall clock jumps backwards by 5 s (still inside the 30 s margin of expiresAt=160_000).
    time.set(135_000);
    const recovered = providerReturning(createBearerToken('t2', 200_000));
    await cache.stamp(fetchWith(recovered.provider, 30_000));
    await drainMacrotask();
    expect(recovered.callCount()).toBe(1);
  });
});

describe('BearerTokenCache: superseded refresh cooldown isolation (AUTH-37)', () => {
  test('a superseded pre-401 failing refresh does not impose cooldown on the newer generation', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    let rejectOld: ((error: Error) => void) | undefined;
    const oldRefresh: TokenProvider = () =>
      new Promise<BearerToken>((_resolve, reject) => {
        rejectOld = reject;
      });
    time.set(35_000);
    await cache.stamp(fetchWith(oldRefresh, 30_000));

    // 401 supersedes oldRefresh and installs short-lived t2 (already inside margin).
    cache.evict('Bearer t1');
    await cache.refreshPostEviction(
      fetchWith(
        providerReturning(createBearerToken('t2', 50_000)).provider,
        30_000,
      ),
    );

    // Old superseded refresh fails later -- must not poison cooldown for t2's generation.
    rejectOld?.(new Error('stale failure'));
    await drainMacrotask();

    const next = providerReturning(createBearerToken('t3', 120_000));
    await cache.stamp(fetchWith(next.provider, 30_000));
    await drainMacrotask();
    expect(next.callCount()).toBe(1);
  });
});

describe('BearerTokenCache: cooldown bypass paths (AUTH-36/AUTH-37)', () => {
  test('cooldown never blocks expired-token fetches or refreshPostEviction()', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    time.set(59_000);
    await cache.stamp(
      fetchWith(() => Promise.reject(new Error('idp down')), 30_000),
    );
    await drainMacrotask();

    // Token expires 1,001 ms later (< 3 s cooldown): must fetch immediately.
    time.set(60_001);
    const afterExpiry = providerReturning(createBearerToken('t2', 90_000));
    expect(
      (await cache.stamp(fetchWith(afterExpiry.provider, 30_000))).token,
    ).toBe('t2');
    expect(afterExpiry.callCount()).toBe(1);

    // Trigger cooldown again on t2, then invoke refreshPostEviction() 500 ms later.
    time.set(70_000);
    await cache.stamp(
      fetchWith(() => Promise.reject(new Error('idp down 2')), 30_000),
    );
    await drainMacrotask();

    time.set(70_500);
    const postEviction = providerReturning(createBearerToken('t3', 150_000));
    expect(
      (
        await cache.refreshPostEviction(
          fetchWith(postEviction.provider, 30_000),
        )
      ).token,
    ).toBe('t3');
    expect(postEviction.callCount()).toBe(1);
  });
});

describe('BearerTokenCache: arrival-time expiry validation (AUTH-35)', () => {
  test('stamp() re-reads the clock on arrival and rejects a token that expired in flight', async () => {
    const time = fakeClock(1_000);
    const cache = new BearerTokenCache(time.clock);
    const slow: TokenProvider = () => {
      time.advance(5_000); // now=6_000 on arrival
      return Promise.resolve(createBearerToken('expired-in-flight', 4_000));
    };

    expect(
      await rejectionOf(cache.stamp(fetchWith(slow, 30_000))),
    ).toBeInstanceOf(AuthResolutionError);

    // Nothing was cached; a subsequent valid fetch succeeds.
    const recovers = providerReturning(createBearerToken('fresh', 20_000));
    expect(
      (await cache.stamp(fetchWith(recovers.provider, 30_000))).token,
    ).toBe('fresh');
    expect(recovers.callCount()).toBe(1);
  });

  test('stamp() brackets arrival-time expiry at the exact AUTH-10 boundary', async () => {
    const time = fakeClock(1_000);
    const cache = new BearerTokenCache(time.clock);
    const justExpired: TokenProvider = () => {
      time.set(6_000);
      return Promise.resolve(createBearerToken('one-ms-late', 5_999));
    };
    expect(
      await rejectionOf(cache.stamp(fetchWith(justExpired, 0))),
    ).toBeInstanceOf(AuthResolutionError);

    // AUTH-10: exact hit on expiresAt is NOT yet expired.
    time.set(1_000);
    const exactHit: TokenProvider = () => {
      time.set(6_000);
      return Promise.resolve(createBearerToken('exact-hit', 6_000));
    };
    expect((await cache.stamp(fetchWith(exactHit, 0))).token).toBe('exact-hit');
  });

  test('refreshPostEviction() re-reads the clock on arrival and rejects an expired-in-flight token', async () => {
    const time = fakeClock(1_000);
    const cache = new BearerTokenCache(time.clock);
    const slow: TokenProvider = () => {
      time.advance(5_000); // now=6_000 on arrival
      return Promise.resolve(createBearerToken('expired-post-eviction', 4_000));
    };

    expect(
      await rejectionOf(cache.refreshPostEviction(fetchWith(slow, 30_000))),
    ).toBeInstanceOf(AuthResolutionError);

    const recovers = providerReturning(createBearerToken('fresh', 20_000));
    expect(
      (await cache.stamp(fetchWith(recovers.provider, 30_000))).token,
    ).toBe('fresh');
  });
});

describe('BearerTokenCache: expired-in-flight background refresh (AUTH-35/AUTH-37)', () => {
  test('a background refresh returning an expired-on-arrival token preserves the cached token and triggers cooldown', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    let calls = 0;
    const slowExpired: TokenProvider = () => {
      calls += 1;
      time.set(40_000); // arrives at 40_000 with expiresAt=38_000
      return Promise.resolve(createBearerToken('already-expired', 38_000));
    };

    time.set(35_000);
    expect((await cache.stamp(fetchWith(slowExpired, 30_000))).token).toBe(
      't1',
    );
    await drainMacrotask();
    expect(calls).toBe(1);

    // Still-valid t1 was preserved, and cooldown runs 3 s from arrival at 40_000.
    time.set(42_999);
    const duringCooldown = await cache.stamp(
      fetchWith(
        unexpectedProvider('in cooldown after AUTH-35 failure'),
        30_000,
      ),
    );
    expect(duringCooldown.token).toBe('t1');

    time.set(43_000);
    const recovered = providerReturning(createBearerToken('t2', 120_000));
    await cache.stamp(fetchWith(recovered.provider, 30_000));
    await drainMacrotask();
    expect(recovered.callCount()).toBe(1);
  });
});

describe('BearerTokenCache: cooldown clears on success and eviction (AUTH-37)', () => {
  test('a successful refresh clears cooldown and a cold fetch after evict() is never blocked', async () => {
    const time = fakeClock(0);
    const cache = new BearerTokenCache(time.clock);
    await cache.stamp(
      fetchWith(
        providerReturning(createBearerToken('t1', 60_000)).provider,
        30_000,
      ),
    );

    time.set(35_000);
    await cache.stamp(
      fetchWith(() => Promise.reject(new Error('idp down')), 30_000),
    );
    await drainMacrotask();

    // Evicting while in cooldown opens the missing zone: next stamp() fetches immediately.
    expect(cache.evict('Bearer t1')).toBeUndefined();
    time.set(35_100);
    const shortLived = providerReturning(createBearerToken('t2', 50_000));
    expect(
      (await cache.stamp(fetchWith(shortLived.provider, 30_000))).token,
    ).toBe('t2');
    expect(shortLived.callCount()).toBe(1);

    // Because the successful fetch cleared cooldown, t2 (inside margin) refreshes right away.
    const next = providerReturning(createBearerToken('t3', 120_000));
    await cache.stamp(fetchWith(next.provider, 30_000));
    await drainMacrotask();
    expect(next.callCount()).toBe(1);
  });
});
