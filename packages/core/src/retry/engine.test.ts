// SPDX-License-Identifier: MIT
// packages/core/src/retry/engine.test.ts
// Exercises: RETRY-7/8 (both axes gate), RETRY-20 (a hint replaces the schedule, unjittered), RETRY-22
// (a pacing failure never masks the upstream failure), RETRY-26/31 (cancellable wait, zero delay
// inline), RETRY-27/RECOV-20 (total-timeout budget with per-attempt shrinking), RETRY-32 (no attempts
// after cancellation), RETRY-34 (the prior-attempt trail rides BESIDE the surfaced error, discarded
// on success, skip-self), XCUT-1 (the surfaced type does not depend on how many attempts ran -- the
// final attempt's own error is what the engine hands back, cancellation included),
// RETRY-35 (discarded body released unread before the wait), RETRY-36/RECOV-19 (503,503,200
// terminates on the 200; a surviving response is returned LIVE), RETRY-39/40 (delay precedence; a
// throwing override is non-fatal -- and a non-finite RETURN from one is the same case, falling back
// to the schedule and logging through the same event; audit #67 / #78), RETRY-42/RECOV-28 (per-call
// state).
import {describe, expect, test} from 'bun:test';
import {HttpStatusError} from '../body/http-status-error.js';
import type {Clock} from '../config/clock.js';
import {Headers} from '../http/headers.js';
import {Protocol} from '../http/protocol.js';
import {Request} from '../http/request.js';
import {Response} from '../http/response.js';
import {Status} from '../http/status.js';
import {IoError, TransportFailureError} from '../io/errors.js';
import {failure, success, type Outcome} from '../recovery/outcome.js';
import {CancellationError} from '../seams/transport.js';
import type {SuppressedErrorLike} from '../suppress.js';
import {countingResponse} from '../testing/fake-transport.js';
import {retryAttempts} from './attempt-trail.js';
import {runWithRetry, type RetryConfig, type RetryDispatch} from './engine.js';
import {retrySettings, type RetrySettings} from './settings.js';

const GET = Request.newBuilder().url('https://example.com').build();
const BARE_POST = Request.newBuilder()
  .method('POST')
  .url('https://example.com')
  .build();

/**
 * The one remaining pairing this engine can build is RECOV-12's -- a release failure riding along
 * with the primary it must not mask. The retry TRAIL is no longer a `SuppressedError` chain, so the
 * only assertions below that use this predicate are the release ones.
 *
 * Asserted on SHAPE, never `instanceof SuppressedError`: the native class is absent on this
 * package's Node floor (>=20.3), where `suppress()` returns a structural stand-in and an
 * `instanceof` assertion would silently assert nothing.
 */
function isSuppressedShape(value: unknown): value is SuppressedErrorLike {
  return (
    value instanceof Error &&
    value.name === 'SuppressedError' &&
    'error' in value &&
    'suppressed' in value
  );
}

/**
 * A fake Clock whose `now`/`monotonic` both advance only when a test advances `clockState.ms`, and
 * whose `sleep` returns instantly while still honoring CFG-17's cancellation contract -- rejecting
 * with the abort reason for an already-aborted signal. Modelling that half matters: the engine
 * delegates its inter-attempt wait to `clock.sleep`, so a fake that always resolved would make
 * RETRY-26's cancellation path untestable without a real timer.
 */
function fakeClock(clockState: {ms: number}): Clock {
  return {
    now: () => clockState.ms,
    monotonic: () => clockState.ms,
    sleep: (_ms, signal) =>
      signal?.aborted === true
        ? Promise.reject(signal.reason as Error)
        : Promise.resolve(),
  };
}

/** A config whose clock advances only when a test advances it, jitter pinned to the midpoint. */
function configOf(
  overrides?: Partial<RetrySettings>,
  clockState = {ms: 0},
): RetryConfig {
  return {
    settings: retrySettings(overrides),
    clock: fakeClock(clockState),
    random: () => 0.5,
  };
}

/** Serves outcomes in order; the last repeats. Records the requests it saw. */
function scriptedDispatch(
  script: readonly Outcome<Response>[],
): RetryDispatch & {calls: Request[]} {
  const calls: Request[] = [];
  const dispatch = (request: Request): Promise<Outcome<Response>> => {
    calls.push(request);
    return Promise.resolve(
      script[Math.min(calls.length - 1, script.length - 1)] ??
        failure(new Error('empty script')),
    );
  };
  return Object.assign(dispatch, {calls});
}

/** A clock that records every duration it is asked to sleep for, and returns immediately. */
function recordingClock(slept: number[]): Clock {
  return {
    now: () => 0,
    monotonic: () => 0,
    sleep: durationMs => {
      slept.push(durationMs);
      return Promise.resolve();
    },
  };
}

/**
 * `defaultClock`'s own precondition, modelled: `Clock.sleep` rejects a non-finite duration with a
 * `RangeError` (`config/clock.ts:148-157`). A fake that slept for any duration at all would hide the
 * bug; this guard is what surfaces it.
 */
function guardingClock(): Clock {
  return {
    now: () => 0,
    monotonic: () => 0,
    sleep: durationMs =>
      Number.isFinite(durationMs)
        ? Promise.resolve()
        : Promise.reject(
            new RangeError(
              `Clock.sleep: durationMs must be a non-negative finite number, got ${String(durationMs)}`,
            ),
          ),
  };
}

/** One retryable failure, then a 200: the shortest script that drives exactly one delay decision. */
function oneFailureThenSuccess(): RetryDispatch {
  return scriptedDispatch([
    failure(new IoError('first')),
    success(countingResponse(200).response),
  ]);
}

/** Installs a capturing global logger for the duration of `body` and returns what it emitted. */
async function captureLogEvents(
  body: () => Promise<void>,
): Promise<Map<string, unknown>[]> {
  const {createLogger, setGlobalLogger, NOOP_LOGGER} =
    await import('../observability/logger.js');
  const events: Map<string, unknown>[] = [];
  setGlobalLogger(
    createLogger((_level, fields) => {
      events.push(new Map(fields));
    }),
  );
  try {
    await body();
  } finally {
    setGlobalLogger(NOOP_LOGGER);
  }
  return events;
}

describe('eligibility (RETRY-7/8)', () => {
  test('a non-retryable failure is surfaced after exactly one attempt', async () => {
    const dispatch = scriptedDispatch([failure(new TypeError('bad'))]);
    const outcome = await runWithRetry(GET, dispatch, configOf());

    expect(dispatch.calls).toHaveLength(1);
    expect(outcome.kind).toBe('failure');
  });

  test('a bare POST is not retried even on a retryable failure (RETRY-7)', async () => {
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);
    await runWithRetry(BARE_POST, dispatch, configOf());

    expect(dispatch.calls).toHaveLength(1);
  });

  test('a retryable failure on an idempotent request exhausts the budget', async () => {
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);
    await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(dispatch.calls).toHaveLength(3);
  });

  test('maxAttempts of 1 disables retries entirely', async () => {
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);
    await runWithRetry(GET, dispatch, configOf({maxAttempts: 1}));

    expect(dispatch.calls).toHaveLength(1);
  });
});

describe('status-driven retry (RETRY-36)', () => {
  test('503, 503, 200 terminates on the 200', async () => {
    const first = countingResponse(503);
    const second = countingResponse(503);
    const third = countingResponse(200);
    const dispatch = scriptedDispatch([
      success(first.response),
      success(second.response),
      success(third.response),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 0}),
    );

    expect(dispatch.calls).toHaveLength(3);
    expect(outcome).toEqual(success(third.response));
  });

  test('each discarded response is released before the next attempt (RETRY-35)', async () => {
    const first = countingResponse(503);
    const second = countingResponse(200);
    const dispatch = scriptedDispatch([
      success(first.response),
      success(second.response),
    ]);

    await runWithRetry(GET, dispatch, configOf({fixedDelayMs: 0}));

    expect(first.cancelCount()).toBe(1);
    expect(second.cancelCount()).toBe(0);
  });

  test('a response that SURVIVES the gates is returned live and unread', async () => {
    const only = countingResponse(503);
    const dispatch = scriptedDispatch([success(only.response)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 1}),
    );

    expect(outcome).toEqual(success(only.response));
    expect(only.cancelCount()).toBe(0);
  });

  test('a non-retryable error status is returned as a live response, never remapped', async () => {
    const only = countingResponse(404);
    const dispatch = scriptedDispatch([success(only.response)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 0}),
    );

    expect(outcome).toEqual(success(only.response));
    expect(only.cancelCount()).toBe(0);
  });
});

describe('delay resolution (RETRY-39/40)', () => {
  test('a caller override wins over every other source', async () => {
    const clock = {ms: 0};
    const config: RetryConfig = {
      ...configOf({fixedDelayMs: 5000}, clock),
      delayOverride: () => 0,
    };
    const dispatch = scriptedDispatch([
      failure(new IoError('reset')),
      success(countingResponse(200).response),
    ]);

    await runWithRetry(GET, dispatch, config);

    expect(dispatch.calls).toHaveLength(2);
  });

  test('a throwing override is non-fatal and falls back to the schedule (RETRY-40)', async () => {
    const config: RetryConfig = {
      ...configOf({fixedDelayMs: 0}),
      delayOverride: () => {
        throw new Error('override exploded');
      },
    };
    const dispatch = scriptedDispatch([
      failure(new IoError('reset')),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, config);

    expect(outcome.kind).toBe('success');
    expect(dispatch.calls).toHaveLength(2);
  });

  test('a finite override is honored unchanged, fractional and huge alike (RETRY-39)', async () => {
    // The finiteness guard below screens `NaN` and the two infinities and nothing else. A fractional
    // or very large delay is still a delay, and RETRY-39 gives the caller precedence over the
    // schedule -- 5000 ms of `fixedDelayMs` here, which neither run waits.
    const slept: number[] = [];
    const clock = recordingClock(slept);

    for (const override of [0.5, Number.MAX_SAFE_INTEGER]) {
      await runWithRetry(
        GET,
        scriptedDispatch([failure(new TransportFailureError('reset'))]),
        {
          settings: retrySettings({maxAttempts: 2, fixedDelayMs: 5000}),
          clock,
          random: () => 0.5,
          delayOverride: () => override,
        },
      );
    }

    expect(slept).toEqual([0.5, Number.MAX_SAFE_INTEGER]);
  });
});

/**
 * RETRY-40 makes a bad override non-fatal. A throw was handled; a non-finite RETURN was not, and it
 * is the worse of the two, because `NaN` fails every comparison downstream instead of failing loudly
 * at the override. Audit #67 / #78 reads the two as one case: drop the value, use the computed
 * schedule, keep going.
 */
describe('a non-finite delayOverride is the throwing case (RETRY-40)', () => {
  test('every non-finite value falls back to the computed schedule', async () => {
    // Asserted on the delays the clock was ASKED for. Three sends alone would also pass against a
    // fake that quietly slept for `NaN`, which is most of them.
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const slept: number[] = [];
      const dispatch = scriptedDispatch([
        failure(new TransportFailureError('connection refused')),
      ]);

      const outcome = await runWithRetry(GET, dispatch, {
        settings: retrySettings({
          maxAttempts: 3,
          initialDelayMs: 200,
          multiplier: 2,
          jitter: 0,
        }),
        clock: recordingClock(slept),
        random: () => 0.5,
        delayOverride: () => bad,
      });

      expect(dispatch.calls).toHaveLength(3);
      expect(slept).toEqual([200, 400]);
      expect(outcome.kind).toBe('failure');
    }
  });

  test('it never reaches Clock.sleep as a duration, so the real failure survives', async () => {
    // The reported symptom, against a clock that guards its input the way `defaultClock` does: the
    // rejection was folded into the terminal failure by RETRY-33's catch-all, so `() => NaN` with
    // `maxAttempts: 3` gave ONE send and surfaced a `RangeError` about `durationMs` in place of the
    // transport failure being retried -- with the real error demoted to the trail.
    const dispatch = scriptedDispatch([
      failure(new TransportFailureError('first')),
      failure(new TransportFailureError('second')),
      failure(new TransportFailureError('third')),
    ]);

    const outcome = await runWithRetry(GET, dispatch, {
      settings: retrySettings({maxAttempts: 3, fixedDelayMs: 0}),
      clock: guardingClock(),
      random: () => 0.5,
      delayOverride: () => Number.NaN,
    });

    expect(dispatch.calls).toHaveLength(3);
    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(TransportFailureError);
    expect((outcome.error as Error).message).toBe('third');
    expect(retryAttempts(outcome.error)).toHaveLength(2);
  });
});

describe('server pacing hints (RETRY-20/22)', () => {
  test('a malformed pacing header never masks the upstream failure (RETRY-22)', async () => {
    const response = countingResponse(503)
      .response.newBuilder()
      .headers(Headers.newBuilder().add('Retry-After', 'garbage').build())
      .build();
    const dispatch = scriptedDispatch([
      success(response),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 0}),
    );

    expect(outcome.kind).toBe('success');
  });

  test('a server pacing hint replaces the schedule for that decision (RETRY-20)', async () => {
    const clock = {ms: 0};
    const response = countingResponse(503)
      .response.newBuilder()
      .headers(Headers.newBuilder().add('Retry-After', '0').build())
      .build();
    // fixedDelayMs would be 60s; the hint of 0 replaces it, so the test does not hang.
    const dispatch = scriptedDispatch([
      success(response),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 60_000}, clock),
    );

    expect(outcome.kind).toBe('success');
    expect(dispatch.calls).toHaveLength(2);
  });
});

describe('total-timeout budget (RETRY-27)', () => {
  test('an exhausted budget stops the loop', async () => {
    const clock = {ms: 0};
    const config = configOf({totalTimeoutMs: 50, fixedDelayMs: 0}, clock);
    const calls: number[] = [];
    const counting: RetryDispatch = (_request, attempt) => {
      calls.push(attempt);
      clock.ms += 40;
      return Promise.resolve(failure(new IoError('reset')));
    };

    await runWithRetry(GET, counting, config);

    expect(calls).toEqual([1, 2]);
  });

  test('a delay that would overshoot the budget is suppressed, not merely clamped', async () => {
    const clock = {ms: 0};
    const config = configOf(
      {totalTimeoutMs: 100, fixedDelayMs: 500, maxAttempts: 5},
      clock,
    );
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);

    await runWithRetry(GET, dispatch, config);

    // elapsed(0) + 500 > 100, so the loop surfaces after the first send rather than sleeping out the
    // remaining 100ms and dispatching a second attempt with no budget left (RETRY-27, RECOV-20).
    expect(dispatch.calls).toHaveLength(1);
  });

  test('a zero budget means unbounded, not immediately exhausted', async () => {
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);
    await runWithRetry(
      GET,
      dispatch,
      configOf({totalTimeoutMs: 0, maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(dispatch.calls).toHaveLength(3);
  });
});

describe('cancellation (RETRY-26/32)', () => {
  test('an already-aborted signal launches no attempt at all', async () => {
    const controller = new AbortController();
    controller.abort();
    const dispatch = scriptedDispatch([
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf(),
      signal: controller.signal,
    });

    expect(dispatch.calls).toHaveLength(0);
    expect(outcome.kind).toBe('failure');
  });

  test('surfaces the SDK CancellationError, not the raw abort reason (N1/XCUT-1)', async () => {
    const {CancellationError} = await import('../seams/transport.js');
    const controller = new AbortController();
    const reason = new Error('caller went away');
    controller.abort(reason);
    const dispatch = scriptedDispatch([
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf(),
      signal: controller.signal,
    });

    expect(outcome.kind).toBe('failure');
    const error = outcome.kind === 'failure' ? outcome.error : undefined;
    expect(error).toBeInstanceOf(CancellationError);
    expect((error as Error).cause).toBe(reason);
  });

  test('aborting during the backoff wait stops the loop promptly', async () => {
    const controller = new AbortController();
    const config: RetryConfig = {
      ...configOf({fixedDelayMs: 60_000, maxAttempts: 5}),
      signal: controller.signal,
    };
    const dispatch: RetryDispatch = () => {
      queueMicrotask(() => {
        controller.abort();
      });
      return Promise.resolve(failure(new IoError('reset')));
    };

    const outcome = await runWithRetry(GET, dispatch, config);

    expect(outcome.kind).toBe('failure');
  });
});

describe('the prior-attempt trail (RETRY-34)', () => {
  test('the FINAL attempt error is surfaced, with the priors reachable beside it', async () => {
    const first = new IoError('first');
    const second = new IoError('second');
    const dispatch = scriptedDispatch([failure(first), failure(second)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 2, fixedDelayMs: 0}),
    );

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    // Not a wrapper: the surfaced value IS attempt 2's own error, so a caller's `instanceof` reads
    // the same here as it does after a single attempt.
    expect(outcome.error).toBe(second);
    expect(retryAttempts(outcome.error)).toEqual([first]);
  });

  test('the surfaced TYPE does not depend on how many attempts ran (XCUT-1)', async () => {
    const one = await runWithRetry(
      GET,
      scriptedDispatch([failure(new TransportFailureError('refused'))]),
      configOf({maxAttempts: 1, fixedDelayMs: 0}),
    );
    // Distinct instances, because `scriptedDispatch` repeats its last entry and RETRY-34's
    // skip-self guard would otherwise empty the trail this row needs to be non-empty.
    const three = await runWithRetry(
      GET,
      scriptedDispatch([
        failure(new TransportFailureError('refused')),
        failure(new TransportFailureError('refused')),
        failure(new TransportFailureError('refused')),
      ]),
      configOf({maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(one.kind).toBe('failure');
    expect(three.kind).toBe('failure');
    if (one.kind !== 'failure' || three.kind !== 'failure') return;
    // Until 2026-09-05 the second of these was a `SuppressedError` and this row was false: the
    // surfaced CLASS was a function of the attempt budget, which is what XCUT-1's conformance
    // clause ("assert the surfaced error is the cancellation type") catches on the abort path.
    expect(one.error).toBeInstanceOf(TransportFailureError);
    expect(three.error).toBeInstanceOf(TransportFailureError);
    expect(retryAttempts(three.error)).toHaveLength(2);
  });

  test('the trail is discarded entirely on eventual success', async () => {
    const first = new IoError('first');
    const dispatch = scriptedDispatch([
      failure(first),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 0}),
    );

    expect(outcome.kind).toBe('success');
    // Nothing was recorded anywhere: the discarded failure carries no trail of its own either.
    expect(retryAttempts(first)).toEqual([]);
  });
});

describe('the trail -- skip-self and single-attempt shapes (RETRY-34)', () => {
  test('a reused instance never suppresses itself (RETRY-34 skip-self)', async () => {
    const reused = new IoError('same instance every time');
    const dispatch = scriptedDispatch([failure(reused)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(outcome).toEqual(failure(reused));
    // Skip-self leaves nothing at all for a transport that reuses one instance across attempts.
    expect(retryAttempts(reused)).toEqual([]);
  });

  test('a single failed attempt surfaces its error unwrapped', async () => {
    const only = new TypeError('not retryable');
    const dispatch = scriptedDispatch([failure(only)]);

    expect(await runWithRetry(GET, dispatch, configOf())).toEqual(
      failure(only),
    );
    expect(retryAttempts(only)).toEqual([]);
  });

  test('a discarded 503 becomes an HttpStatusError in the trail without draining its body (RETRY-34/RETRY-35)', async () => {
    // The 503 is DISCARDED (attempt 1 retries), so it is closed unread and recorded as an
    // HttpStatusError in the trail; the second attempt's IoError is what the loop surfaces. A 503
    // that instead SURVIVES the gates is never remapped -- covered by 'a response that SURVIVES
    // the gates is returned live and unread'.
    const dispatch = scriptedDispatch([
      success(countingResponse(503).response),
      failure(new IoError('final')),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 2, fixedDelayMs: 0}),
    );

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(IoError);
    expect(retryAttempts(outcome.error)[0]).toBeInstanceOf(HttpStatusError);
  });
});

describe('a discarded response OUTSIDE the 400-599 band (V14/N2, XCUT-8)', () => {
  test('a widened retryable status yields RetryDiscardedResponseError, not a "successful exception"', async () => {
    const {RetryDiscardedResponseError} = await import('./errors.js');
    // A caller may widen `retryableStatuses` to include a sub-400 code. `toHttpError` correctly
    // returns null for it (BODY-31), and the engine used to fabricate
    // `new HttpStatusError(200, ...)` -- exactly the "successful exception" XCUT-8 forbids, built by
    // core itself. The trail now carries a leaf that says what actually happened.
    const dispatch = scriptedDispatch([
      success(countingResponse(200).response),
      failure(new IoError('final')),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({
        maxAttempts: 2,
        fixedDelayMs: 0,
        retryableStatuses: new Set([200]),
      }),
    );

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    const [discarded] = retryAttempts(outcome.error);
    expect(discarded).toBeInstanceOf(RetryDiscardedResponseError);
    expect(discarded).not.toBeInstanceOf(HttpStatusError);
    expect((discarded as {status: number}).status).toBe(200);
  });

  test('a discarded 404 still becomes an HttpStatusError -- the band is unchanged', async () => {
    const dispatch = scriptedDispatch([
      success(countingResponse(404).response),
      failure(new IoError('final')),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({
        maxAttempts: 2,
        fixedDelayMs: 0,
        retryableStatuses: new Set([404]),
      }),
    );

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(retryAttempts(outcome.error)[0]).toBeInstanceOf(HttpStatusError);
  });
});

describe('the inter-attempt wait (RETRY-26/31)', () => {
  test('a positive delay is awaited through the injected clock, and the loop then continues', async () => {
    const slept: number[] = [];
    const config: RetryConfig = {
      settings: retrySettings({fixedDelayMs: 250, maxAttempts: 2}),
      clock: {
        now: () => 0,
        monotonic: () => 0,
        sleep: ms => {
          slept.push(ms);
          return Promise.resolve();
        },
      },
      random: () => 0.5,
    };
    const dispatch = scriptedDispatch([
      failure(new IoError('reset')),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, config);

    expect(outcome.kind).toBe('success');
    // RETRY-13: the wait goes through the single-sourced Clock seam, never a private timer.
    expect(slept).toEqual([250]);
  });

  test('a zero delay short-circuits the clock entirely (RETRY-31)', async () => {
    let sleeps = 0;
    const config: RetryConfig = {
      settings: retrySettings({fixedDelayMs: 0, maxAttempts: 2}),
      clock: {
        now: () => 0,
        monotonic: () => 0,
        sleep: () => {
          sleeps += 1;
          return Promise.resolve();
        },
      },
      random: () => 0.5,
    };
    const dispatch = scriptedDispatch([
      failure(new IoError('reset')),
      success(countingResponse(200).response),
    ]);

    await runWithRetry(GET, dispatch, config);

    expect(sleeps).toBe(0);
  });
});

describe('the inter-attempt wait -- degenerate and hostile delays', () => {
  test('a negative delay from a caller override never reaches the clock (RETRY-40)', async () => {
    let sleeps = 0;
    const config: RetryConfig = {
      settings: retrySettings({maxAttempts: 2}),
      clock: {
        now: () => 0,
        monotonic: () => 0,
        sleep: () => {
          sleeps += 1;
          return Promise.reject(new RangeError('negative'));
        },
      },
      random: () => 0.5,
      delayOverride: () => -5,
    };
    const dispatch = scriptedDispatch([
      failure(new IoError('reset')),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, config);

    expect(outcome.kind).toBe('success');
    expect(sleeps).toBe(0);
  });

  test('a clock whose sleep fails for a reason other than abort is not swallowed', async () => {
    const config: RetryConfig = {
      settings: retrySettings({fixedDelayMs: 10, maxAttempts: 3}),
      clock: {
        now: () => 0,
        monotonic: () => 0,
        sleep: () => Promise.reject(new RangeError('misbehaving clock')),
      },
      random: () => 0.5,
    };
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);

    const outcome = await runWithRetry(GET, dispatch, config);

    // Folded into the outcome rather than escaping as a bare rejection, and it stops the loop
    // instead of silently becoming an extra attempt.
    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(RangeError);
    expect(dispatch.calls).toHaveLength(1);
  });
});

describe('cancellation while an attempt is in flight (RETRY-32)', () => {
  test('a retryable response arriving after the abort is released, not leaked (RETRY-32)', async () => {
    const controller = new AbortController();
    const inFlight = countingResponse(503);
    const dispatch: RetryDispatch = () => {
      // Aborts while this very attempt is in flight, so its response arrives to a cancelled call.
      controller.abort();
      return Promise.resolve(success(inFlight.response));
    };

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({fixedDelayMs: 0, maxAttempts: 3}),
      signal: controller.signal,
    });

    expect(outcome.kind).toBe('failure');
    expect(inFlight.cancelCount()).toBe(1);
  });

  test('a response that ENDS the loop is handed to the caller live, even after an abort (RETRY-32)', async () => {
    const controller = new AbortController();
    const arriving = countingResponse(200);
    const dispatch: RetryDispatch = () => {
      controller.abort();
      return Promise.resolve(success(arriving.response));
    };

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({fixedDelayMs: 0}),
      signal: controller.signal,
    });

    // Not a leak: ownership transfers to the caller, which is the only reader that could close it.
    // RETRY-32's "closed rather than leaked" bites on responses the ENGINE discards, above.
    expect(outcome).toEqual(success(arriving.response));
    expect(arriving.cancelCount()).toBe(0);
  });

  test('an abort raised WHILE the wait is pending settles it promptly (RETRY-26)', async () => {
    const controller = new AbortController();
    const config: RetryConfig = {
      ...configOf({fixedDelayMs: 60_000, maxAttempts: 5}),
      signal: controller.signal,
    };
    const dispatch: RetryDispatch = () => {
      controller.abort();
      return Promise.resolve(failure(new IoError('reset')));
    };

    const outcome = await runWithRetry(GET, dispatch, config);

    // The fake clock rejects with the abort reason; the engine absorbs it and the next iteration's
    // RETRY-32 check is what actually stops the loop.
    expect(outcome.kind).toBe('failure');
  });
});

describe('a cancelled backoff surfaces the cancellation TYPE (XCUT-1)', () => {
  /** Aborts from inside attempt 1, so the loop reaches its RETRY-32 check with a one-entry trail. */
  function abortAfterOneAttempt(
    controller: AbortController,
    first: unknown,
  ): RetryDispatch & {sends: number} {
    const dispatch = (): Promise<Outcome<Response>> => {
      dispatch.sends += 1;
      controller.abort();
      return Promise.resolve(failure(first));
    };
    dispatch.sends = 0;
    return dispatch;
  }

  test('the surfaced error is CancellationError, with the prior attempt beside it', async () => {
    const controller = new AbortController();
    const first = new IoError('reset');
    const dispatch = abortAfterOneAttempt(controller, first);

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({fixedDelayMs: 60_000, maxAttempts: 5}),
      signal: controller.signal,
    });

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    // `abortToSdkError` maps the abort to this type one line before the trail is attached; until
    // 2026-09-05 the trail wrapper undid the mapping immediately, and a cancelled backoff ALWAYS
    // has a non-empty trail -- so `instanceof CancellationError` was false for every one of them.
    expect(outcome.error).toBeInstanceOf(CancellationError);
    expect(retryAttempts(outcome.error)).toEqual([first]);
  });

  test('the trail already covers every send, so length is NOT one less than the count', async () => {
    const controller = new AbortController();
    const first = new IoError('reset');
    const dispatch = abortAfterOneAttempt(controller, first);

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({fixedDelayMs: 60_000, maxAttempts: 5}),
      signal: controller.signal,
    });

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    // The surfaced error is SYNTHESIZED at the RETRY-32 gate, not raised by a send, so it is not an
    // attempt's error and the trail already accounts for all of them. `length + 1` would say two
    // sends where one happened -- which is why no TSDoc here offers that arithmetic.
    expect(dispatch.sends).toBe(1);
    expect(retryAttempts(outcome.error)).toHaveLength(1);
  });
});

describe('the RETRY-32 gate can synthesize a TransportFailureError too', () => {
  test('a TIMEOUT signal takes the same synthesized path, as TransportFailureError', async () => {
    // `abortToSdkError` branches on `isTimeoutSignal`, so the engine's own RETRY-32 gate can
    // synthesize a `TransportFailureError` too. Narrowing a catch to that class therefore does NOT
    // guarantee the caught error came from a send.
    const controller = new AbortController();
    const first = new IoError('reset');
    const dispatch: RetryDispatch & {sends: number} = Object.assign(
      (): Promise<Outcome<Response>> => {
        dispatch.sends += 1;
        controller.abort(new DOMException('timed out', 'TimeoutError'));
        return Promise.resolve(failure(first));
      },
      {sends: 0},
    );

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({fixedDelayMs: 60_000, maxAttempts: 5}),
      signal: controller.signal,
    });

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(TransportFailureError);
    expect(outcome.error).not.toBeInstanceOf(CancellationError);
    expect(dispatch.sends).toBe(1);
    expect(retryAttempts(outcome.error)).toHaveLength(1);
  });
});

describe('a throwing attempt still carries the trail (RETRY-33/34)', () => {
  test('a throw from inside the attempt is folded into a failure outcome, trail intact', async () => {
    const calls: number[] = [];
    const dispatch: RetryDispatch = (_request, attempt) => {
      calls.push(attempt);
      if (attempt === 1) return Promise.resolve(failure(new IoError('first')));
      throw new RangeError('decision blew up');
    };

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(calls).toEqual([1, 2]);
    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBeInstanceOf(RangeError);
    // RETRY-34: attempt 1's failure would have been lost had the throw escaped as a rejection.
    expect((retryAttempts(outcome.error)[0] as Error).message).toBe('first');
  });
});

describe('the trail with more than two entries (RETRY-34)', () => {
  test('three distinct attempt failures list flat, oldest first', async () => {
    const dispatch = scriptedDispatch([
      failure(new IoError('first')),
      failure(new IoError('second')),
      failure(new IoError('third')),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 3, fixedDelayMs: 0}),
    );

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect((outcome.error as Error).message).toBe('third');
    // A flat list in wire order. The `SuppressedError` pair is binary, so N priors used to fold
    // into a nested chain a caller had to walk; nothing about RETRY-34 asked for that shape.
    expect(
      retryAttempts(outcome.error).map(entry => (entry as Error).message),
    ).toEqual(['first', 'second']);
  });
});

/** A response whose body's `cancel()` hook throws when the engine closes it unread. */
function uncancellableResponse(
  status = 204,
  cancelError: Error = new IoError('cancel blew up'),
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from([1]));
    },
    cancel() {
      throw cancelError;
    },
  });
  return Response.newBuilder()
    .request(GET)
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(status))
    .body(body)
    .build();
}

describe('a failing release never becomes primary (RECOV-12, RETRY-35)', () => {
  test('a release that throws does not discard the retry decision it was released for', async () => {
    let sends = 0;
    const dispatch: RetryDispatch = () => {
      sends += 1;
      return Promise.resolve(success(uncancellableResponse()));
    };

    const outcome = await runWithRetry(GET, dispatch, {
      ...configOf({
        maxAttempts: 2,
        fixedDelayMs: 0,
        retryableStatuses: new Set([204]),
      }),
    });

    // The whole budget is spent and the surviving response is returned, exactly as if the release
    // had succeeded. A bare `finally { await close() }` would instead have thrown the teardown
    // failure out of the decision it was returning -- one send, and a cancel error where a retry
    // decision belonged.
    expect(sends).toBe(2);
    expect(outcome.kind).toBe('success');
  });
});

describe('a failing release -- masking and self-suppression (RECOV-12, RETRY-35)', () => {
  function throwingNowClock(error: Error): Clock {
    return {
      now() {
        throw error;
      },
      monotonic: () => 0,
      sleep: () => Promise.resolve(),
    };
  }

  test('the schedule failure stays primary when the release fails too', async () => {
    const hostile = uncancellableResponse(
      503,
      new IoError('cancel failed too'),
    );
    const dispatch = scriptedDispatch([success(hostile)]);

    const outcome = await runWithRetry(GET, dispatch, {
      settings: retrySettings({maxAttempts: 3, fixedDelayMs: 0}),
      clock: throwingNowClock(new IoError('clock failed during pacing')),
      random: () => 0.5,
    });

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(isSuppressedShape(outcome.error)).toBe(true);
    if (!isSuppressedShape(outcome.error)) return;
    expect((outcome.error.error as Error).message).toBe(
      'clock failed during pacing',
    );
    expect((outcome.error.suppressed as Error).message).toBe(
      'cancel failed too',
    );
  });

  test('a release failure is never suppressed under itself', async () => {
    const shared = new IoError('shared failure instance');
    const hostile = uncancellableResponse(503, shared);
    const dispatch = scriptedDispatch([success(hostile)]);

    const outcome = await runWithRetry(GET, dispatch, {
      settings: retrySettings({maxAttempts: 3, fixedDelayMs: 0}),
      clock: throwingNowClock(shared),
      random: () => 0.5,
    });

    expect(outcome.kind).toBe('failure');
    if (outcome.kind !== 'failure') return;
    expect(outcome.error).toBe(shared);
    expect(isSuppressedShape(outcome.error)).toBe(false);
  });
});

describe('budget precondition', () => {
  test('a non-finite maxAttempts is rejected at the engine, not left to loop forever', async () => {
    // Both adapters reach the engine with settings a caller supplied. `retryStep` guards the
    // per-call override route; this is the guard for every other route, including
    // `dispatchWithRetry`, which takes a RetryConfig straight from its caller.
    const rogue = {
      ...retrySettings({fixedDelayMs: 0}),
      maxAttempts: Number.POSITIVE_INFINITY,
    };
    const dispatch = scriptedDispatch([failure(new IoError('reset'))]);

    const reason = await runWithRetry(GET, dispatch, {
      ...configOf(),
      settings: rogue,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect((reason as Error).message).toContain('finite count >= 1');
    expect(dispatch.calls).toHaveLength(0);
  });
});

describe('per-call state (RETRY-42, RECOV-28)', () => {
  test('concurrent invocations do not clobber each other’s budget', async () => {
    const settings = retrySettings({maxAttempts: 3, fixedDelayMs: 0});
    const config: RetryConfig = {
      settings,
      clock: fakeClock({ms: 0}),
      random: () => 0.5,
    };
    const left = scriptedDispatch([failure(new IoError('left'))]);
    const right = scriptedDispatch([failure(new IoError('right'))]);

    await Promise.all([
      runWithRetry(GET, left, config),
      runWithRetry(GET, right, config),
    ]);

    expect(left.calls).toHaveLength(3);
    expect(right.calls).toHaveLength(3);
  });
});

describe('Phase 7b retrofit: structured retry logging', () => {
  test('emits attemptFailed per retry and exhausted when attempts run out', async () => {
    const events = await captureLogEvents(async () => {
      await runWithRetry(
        GET,
        scriptedDispatch([
          failure(new IoError('first')),
          failure(new IoError('second')),
          failure(new IoError('third')),
        ]),
        configOf({maxAttempts: 3, fixedDelayMs: 0}),
      );
    });

    const failedEvents = events.filter(
      e => e.get('event') === 'http.retry.attemptFailed',
    );
    expect(failedEvents).toHaveLength(2);
    expect(failedEvents[0]?.get('attempt')).toBe(1);
    expect(failedEvents[1]?.get('attempt')).toBe(2);

    const exhaustedEvents = events.filter(
      e => e.get('event') === 'http.retry.exhausted',
    );
    expect(exhaustedEvents).toHaveLength(1);
    expect(exhaustedEvents[0]?.get('attempts')).toBe(3);
  });

  test('emits delayOverrideFailed when delayOverride throws', async () => {
    const events = await captureLogEvents(async () => {
      await runWithRetry(GET, oneFailureThenSuccess(), {
        ...configOf({maxAttempts: 2, fixedDelayMs: 0}),
        delayOverride: () => {
          throw new Error('bad override');
        },
      });
    });

    const overrideFailed = events.filter(
      e => e.get('event') === 'http.retry.delayOverrideFailed',
    );
    expect(overrideFailed).toHaveLength(1);
    expect(overrideFailed[0]?.get('cause')).toBe('Error: bad override');
  });

  test('emits delayOverrideFailed when delayOverride returns a non-finite delay', async () => {
    // "Treated exactly like one that throws" (RETRY-40) is a claim about the diagnostic too: an
    // override dropped in silence is a schedule the operator cannot explain from the configuration.
    // Same event, same level, same emit path -- only the cause differs, and it names the value.
    const events = await captureLogEvents(async () => {
      await runWithRetry(GET, oneFailureThenSuccess(), {
        ...configOf({maxAttempts: 2, fixedDelayMs: 0}),
        delayOverride: () => Number.NaN,
      });
    });

    const overrideFailed = events.filter(
      e => e.get('event') === 'http.retry.delayOverrideFailed',
    );
    expect(overrideFailed).toHaveLength(1);
    expect(overrideFailed[0]?.get('cause')).toBe(
      'delayOverride returned a non-finite delay: NaN',
    );
  });
});

/** A 503 whose body never ends and stalls on any pull, modelling a trickling or endless peer (#118). */
function stalling503(): {
  readonly response: Response;
  readonly pulls: () => number;
  readonly cancelled: () => boolean;
} {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from([120]));
    },
    pull() {
      pulls += 1;
      // Intentionally never enqueues or closes: any caller that tries to drain this hangs.
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = Response.newBuilder()
    .request(GET)
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(503))
    .body(body)
    .build();
  return {
    response,
    pulls: () => pulls,
    cancelled: () => cancelled,
  };
}

function raceTimeout<T>(
  work: Promise<T>,
  ms = 500,
): Promise<
  {readonly kind: 'done'; readonly value: T} | {readonly kind: 'timeout'}
> {
  return Promise.race([
    work.then(value => ({kind: 'done' as const, value})),
    new Promise<{readonly kind: 'timeout'}>(resolve => {
      setTimeout(() => {
        resolve({kind: 'timeout'});
      }, ms).unref();
    }),
  ]);
}

describe('discarded responses are closed unread, never drained (#118, RETRY-35)', () => {
  test('a slow or endless 503 body is cancelled unread and does not block the next attempt', async () => {
    const slow = stalling503();
    const ok = countingResponse(200);
    const dispatch = scriptedDispatch([
      success(slow.response),
      success(ok.response),
    ]);

    const settled = await raceTimeout(
      runWithRetry(GET, dispatch, configOf({maxAttempts: 3, fixedDelayMs: 0})),
    );

    expect(settled.kind).toBe('done');
    if (settled.kind !== 'done') return;
    expect(settled.value.kind).toBe('success');
    if (settled.value.kind !== 'success') return;
    expect(settled.value.value).toBe(ok.response);
    expect(dispatch.calls).toHaveLength(2);
    expect(slow.pulls()).toBe(0);
    expect(slow.cancelled()).toBe(true);
    expect(ok.cancelCount()).toBe(0);
  });

  test('a discarded 503 with an endless body closes unread when the next delay overshoots totalTimeoutMs', async () => {
    const slow = stalling503();
    const dispatch = scriptedDispatch([success(slow.response)]);

    const settled = await raceTimeout(
      runWithRetry(
        GET,
        dispatch,
        configOf({maxAttempts: 3, fixedDelayMs: 600, totalTimeoutMs: 500}),
      ),
    );

    expect(settled.kind).toBe('done');
    if (settled.kind !== 'done') return;
    expect(settled.value.kind).toBe('failure');
    if (settled.value.kind !== 'failure') return;
    expect(settled.value.error).toBeInstanceOf(HttpStatusError);
    expect((settled.value.error as HttpStatusError).status).toBe(503);
    expect((settled.value.error as HttpStatusError).body()).toBeUndefined();
    expect(slow.pulls()).toBe(0);
    expect(slow.cancelled()).toBe(true);
  });
});

describe('discarded responses still populate the retry trail without reading (#118, RETRY-34)', () => {
  test('a discarded 503 records an HttpStatusError in the trail without reading its body', async () => {
    const slow = stalling503();
    const finalError = new IoError('final');
    const dispatch = scriptedDispatch([
      success(slow.response),
      failure(finalError),
    ]);

    const settled = await raceTimeout(
      runWithRetry(GET, dispatch, configOf({maxAttempts: 2, fixedDelayMs: 0})),
    );

    expect(settled.kind).toBe('done');
    if (settled.kind !== 'done') return;
    expect(settled.value.kind).toBe('failure');
    if (settled.value.kind !== 'failure') return;
    expect(settled.value.error).toBe(finalError);
    const priors = retryAttempts(settled.value.error);
    expect(priors).toHaveLength(1);
    expect(priors[0]).toBeInstanceOf(HttpStatusError);
    expect((priors[0] as HttpStatusError).status).toBe(503);
    expect((priors[0] as HttpStatusError).body()).toBeUndefined();
    expect((priors[0] as HttpStatusError).preview()).toBeNull();
    expect(slow.pulls()).toBe(0);
    expect(slow.cancelled()).toBe(true);
  });
});
