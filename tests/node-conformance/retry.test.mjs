// SPDX-License-Identifier: MIT
// tests/node-conformance/retry.test.mjs
//
// Phase 5a is a runtime-divergent surface at three specific points, and each one fails silently rather
// than loudly if the runtimes disagree:
//
//   1. `classify.ts` draws RETRY-23-vs-RETRY-24 (caller abort never retryable, read timeout still
//      retryable) off the abort reason's `name`. That reason is a `DOMException` produced by
//      `AbortSignal.timeout()`, whose class and `name` are the runtime's, not this package's -- if
//      Node named it anything but `TimeoutError`, every timed-out request would silently stop being
//      retried and `bun test` would still be green.
//   2. RETRY-34's trail used to go through `suppress()`, which picks the native `SuppressedError` or
//      the shape-compatible fallback depending on the runtime -- Bun has the global, the declared
//      floor (`engines.node >=20.3`) does not, and this suite's matrix runs both legs. #72 took that
//      branch off the retry path entirely: the final attempt's own error is surfaced and the trail
//      rides in a side table. So the assertion moved with it, from "the wrapper has the same shape on
//      either runtime" to "neither runtime produces a wrapper", which is the stronger claim and the
//      one a reintroduced `suppress()` would break differently on Node 20 than on Node 24.
//   3. RETRY-35's "release the discarded response" rides on Web Streams: a discarded response is
//      closed unread by `Response.close()`, cancelling its body stream before the backoff wait.
//      Node's `cancel()` timing is an independent implementation of Bun's.
//   4. The inter-attempt wait itself is `defaultClock.sleep` (CFG-17), the one place the retry path
//      touches a real `setTimeout` and a real `AbortSignal` listener. The unit suite injects a fake
//      clock -- deliberately, so it stays deterministic -- which means the real timer/abort race is
//      covered HERE and nowhere else.
//
// The engine itself is `@internal` with no public subpath in `exports`, so it is reached by direct
// `dist/` file path, per this suite's import rule.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, before, describe, it} from 'node:test';
import {
  CancellationError,
  Protocol,
  Request,
  RequestOptions,
  Response,
  retryAttempts,
  standardResilience,
  Status,
  toHttpError,
} from '@dexpace/core';
import {fetchTransport} from '@dexpace/transport-fetch';
import {undiciTransport} from '@dexpace/transport-undici';
import {
  isRetryableFailure,
  RETRYABLE_STATUSES,
} from '../../packages/core/dist/retry/classify.js';
import {runWithRetry} from '../../packages/core/dist/retry/engine.js';
import {retrySettings} from '../../packages/core/dist/retry/settings.js';
import {failure, success} from '../../packages/core/dist/recovery/outcome.js';
import {defaultClock} from '../../packages/core/dist/config/clock.js';

const GET = Request.newBuilder().url('https://example.com').build();

const zeroClock = {
  now: () => 0,
  monotonic: () => 0,
  sleep: () => Promise.resolve(),
};

function configOf(overrides) {
  return {
    settings: retrySettings(overrides),
    clock: zeroClock,
    random: () => 0.5,
  };
}

/** Mirrors `testing/fake-transport.ts`'s helper: release is observable only through the body stream. */
function countingResponse(status) {
  let releases = 0;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.from([1]));
    },
    pull(controller) {
      releases += 1;
      controller.close();
    },
    cancel() {
      releases += 1;
    },
  });
  const response = Response.newBuilder()
    .request(GET)
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(status))
    .body(body)
    .build();
  return {response, cancelCount: () => releases};
}

function scriptedDispatch(script) {
  const calls = [];
  const dispatch = request => {
    calls.push(request);
    return Promise.resolve(
      script[Math.min(calls.length - 1, script.length - 1)],
    );
  };
  dispatch.calls = calls;
  return dispatch;
}

describe('retry classification on the declared Node floor', () => {
  it("names AbortSignal.timeout()'s reason TimeoutError, which RETRY-24 keys off", async () => {
    const signal = AbortSignal.timeout(1);
    // A ref'd deadline holds the loop open and fails the case if the abort never arrives -- awaiting
    // the unref'd timer alone is what this suite's README warns against.
    const aborted = await new Promise(resolve => {
      const deadline = setTimeout(() => {
        resolve(false);
      }, 1000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(deadline);
          resolve(true);
        },
        {once: true},
      );
    });

    assert.equal(aborted, true);
    assert.equal(signal.reason.name, 'TimeoutError');
    assert.equal(isRetryableFailure(signal.reason, RETRYABLE_STATUSES), true);
  });

  it('treats a caller abort as never retryable (RETRY-23)', () => {
    const controller = new AbortController();
    controller.abort();

    assert.equal(controller.signal.reason.name, 'AbortError');
    assert.equal(
      isRetryableFailure(controller.signal.reason, RETRYABLE_STATUSES),
      false,
    );
  });
});

describe('the retry engine on the declared Node floor', () => {
  it('surfaces the final attempt error itself, on a runtime that may lack SuppressedError', async () => {
    // Timeout aborts, because they are the retryable throwable this suite can build without reaching
    // into another `dist/` module -- two of them exhaust the budget and produce a one-entry trail.
    const first = new DOMException('timed out', 'TimeoutError');
    const last = new DOMException('timed out again', 'TimeoutError');
    const dispatch = scriptedDispatch([failure(first), failure(last)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 2, fixedDelayMs: 0}),
    );

    assert.equal(dispatch.calls.length, 2);
    assert.equal(outcome.kind, 'failure');
    assert.equal(outcome.error, last);
    assert.notEqual(outcome.error.name, 'SuppressedError');
    // RETRY-34's trail, read through the accessor as a CONSUMER reaches it -- the `@dexpace/core`
    // specifier and the built `dist/`, not the engine's own module path.
    const priors = retryAttempts(outcome.error);
    assert.equal(priors.length, 1);
    assert.equal(priors[0], first);
  });

  it('releases a discarded response unread via cancel, over Node Web Streams (RETRY-35)', async () => {
    const discarded = countingResponse(503);
    const kept = countingResponse(200);
    const dispatch = scriptedDispatch([
      success(discarded.response),
      success(kept.response),
    ]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({fixedDelayMs: 0}),
    );

    assert.equal(outcome.kind, 'success');
    assert.equal(discarded.cancelCount(), 1);
    assert.equal(kept.cancelCount(), 0);
  });

  it('returns a response that survives the gates live and unread (RETRY-36)', async () => {
    const only = countingResponse(503);
    const dispatch = scriptedDispatch([success(only.response)]);

    const outcome = await runWithRetry(
      GET,
      dispatch,
      configOf({maxAttempts: 1}),
    );

    assert.equal(outcome.kind, 'success');
    assert.equal(only.cancelCount(), 0);
  });

  it('waits on a REAL timer between attempts and resumes the loop (RETRY-26/31)', async () => {
    const dispatch = scriptedDispatch([
      failure(new DOMException('timed out', 'TimeoutError')),
      success(countingResponse(200).response),
    ]);

    const outcome = await runWithRetry(GET, dispatch, {
      settings: retrySettings({fixedDelayMs: 1, maxAttempts: 2}),
      clock: defaultClock,
      random: () => 0.5,
    });

    assert.equal(outcome.kind, 'success');
    assert.equal(dispatch.calls.length, 2);
  });

  it('cuts a REAL pending wait short when the caller aborts (RETRY-26/32)', async () => {
    const controller = new AbortController();
    const dispatch = () => {
      // Aborts from a macrotask, so the loop is already inside `defaultClock.sleep`'s timer when it
      // fires -- the abort LISTENER settles the race, not the already-aborted short-circuit.
      setTimeout(() => {
        controller.abort();
      }, 1);
      return Promise.resolve(
        failure(new DOMException('timed out', 'TimeoutError')),
      );
    };
    const startedAt = defaultClock.monotonic();

    const outcome = await runWithRetry(GET, dispatch, {
      settings: retrySettings({fixedDelayMs: 60_000, maxAttempts: 5}),
      clock: defaultClock,
      random: () => 0.5,
      signal: controller.signal,
    });

    assert.equal(outcome.kind, 'failure');
    // The point of the case: it returned instead of sleeping out the full 60s backoff.
    assert.ok(defaultClock.monotonic() - startedAt < 5_000);
    // XCUT-1 over a REAL AbortSignal and a REAL timer, which is the half the unit suite's injected
    // clock cannot reach. The trail is non-empty here by construction, so before #72 this was a
    // `SuppressedError` and the assertion below was false.
    assert.ok(outcome.error instanceof CancellationError);
  });
});

describe('slow or endless error bodies over real transports on Node (#118, RETRY-35, HTTP-52)', () => {
  let server;
  let origin;
  const activeTimers = new Set();
  const routeHits = new Map();

  function trackInterval(fn, ms) {
    const id = setInterval(fn, ms);
    id.unref();
    activeTimers.add(id);
    return id;
  }

  function clearTracked(id) {
    clearInterval(id);
    activeTimers.delete(id);
  }

  function trickle503(res) {
    res.writeHead(503, {'content-type': 'text/plain'});
    res.flushHeaders();
    const id = trackInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearTracked(id);
        return;
      }
      res.write('x');
    }, 100);
    res.on('close', () => clearTracked(id));
  }

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const key = `${url.pathname}${url.search}`;
      const hit = (routeHits.get(key) ?? 0) + 1;
      routeHits.set(key, hit);

      if (url.pathname === '/trickle-then-ok') {
        if (hit === 1) {
          trickle503(res);
          return;
        }
        res.writeHead(200, {'content-type': 'text/plain'});
        res.end('recovered');
        return;
      }

      if (url.pathname === '/always-trickle') {
        trickle503(res);
        return;
      }

      if (url.pathname === '/endless-500') {
        res.writeHead(500, {'content-type': 'application/octet-stream'});
        const chunk = Buffer.alloc(64 * 1024, 65);
        const id = trackInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearTracked(id);
            return;
          }
          res.write(chunk);
        }, 1);
        res.on('close', () => clearTracked(id));
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address();
    origin = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    for (const id of activeTimers) clearInterval(id);
    activeTimers.clear();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  for (const [label, createTransport] of [
    ['fetch', () => fetchTransport()],
    ['undici', () => undiciTransport()],
  ]) {
    it(`${label}: retries past a trickling 503 and returns the subsequent 200 within timeoutMs/totalTimeoutMs`, async () => {
      const transport = createTransport();
      const runtime = standardResilience(transport, {
        retry: {
          settings: {maxAttempts: 3, fixedDelayMs: 25, totalTimeoutMs: 500},
        },
      });
      const path = `/trickle-then-ok?t=${label}`;
      const req = Request.newBuilder().url(`${origin}${path}`).build();
      const opts = RequestOptions.newBuilder().timeoutMs(500).build();
      const started = defaultClock.monotonic();

      let timer;
      try {
        const settled = await Promise.race([
          runtime.send(req, opts).then(response => ({kind: 'done', response})),
          new Promise(resolve => {
            timer = setTimeout(() => {
              resolve({kind: 'timeout'});
            }, 1_500);
          }),
        ]);
        assert.equal(settled.kind, 'done');
        assert.equal(settled.response.status.code, 200);
        assert.equal(await settled.response.text(), 'recovered');
        assert.equal(routeHits.get(path), 2);
        assert.ok(defaultClock.monotonic() - started < 1_500);
      } finally {
        clearTimeout(timer);
        await transport.close();
      }
    });

    it(`${label}: settles promptly when every attempt returns a trickling 503 under timeoutMs/totalTimeoutMs`, async () => {
      const transport = createTransport();
      const runtime = standardResilience(transport, {
        retry: {
          settings: {maxAttempts: 3, fixedDelayMs: 50, totalTimeoutMs: 500},
        },
      });
      const path = `/always-trickle?t=${label}`;
      const req = Request.newBuilder().url(`${origin}${path}`).build();
      const opts = RequestOptions.newBuilder().timeoutMs(500).build();
      const started = defaultClock.monotonic();

      let timer;
      try {
        const settled = await Promise.race([
          runtime.send(req, opts).then(
            async response => {
              const status = response.status.code;
              await response.close();
              return {kind: 'response', status};
            },
            error => ({kind: 'error', error}),
          ),
          new Promise(resolve => {
            timer = setTimeout(() => {
              resolve({kind: 'timeout'});
            }, 1_500);
          }),
        ]);
        assert.notEqual(settled.kind, 'timeout');
        assert.ok((routeHits.get(path) ?? 0) >= 2);
        assert.ok(defaultClock.monotonic() - started < 1_500);
      } finally {
        clearTimeout(timer);
        await transport.close();
      }
    });

    it(`${label}: toHttpError stops at 1 MiB and cancels an endless streaming 500 body`, async () => {
      const transport = createTransport();
      const req = Request.newBuilder()
        .url(`${origin}/endless-500?t=${label}`)
        .build();

      let timer;
      try {
        const response = await transport.send(req);
        const settled = await Promise.race([
          toHttpError(response).then(error => ({kind: 'done', error})),
          new Promise(resolve => {
            timer = setTimeout(() => {
              resolve({kind: 'timeout'});
            }, 2_000);
          }),
        ]);
        assert.equal(settled.kind, 'done');
        assert.equal(settled.error.status, 500);
        assert.equal(settled.error.body().contentLength, 1024 * 1024);
      } finally {
        clearTimeout(timer);
        await transport.close();
      }
    });
  }
});
