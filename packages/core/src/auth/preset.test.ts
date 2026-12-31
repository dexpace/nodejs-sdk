// SPDX-License-Identifier: MIT
// packages/core/src/auth/preset.test.ts
// Exercises: PIPE-24 ("installs into empty pillar slots only" -- true by construction, since the preset
// always starts from a fresh PipelineBuilder), PIPE-39 (installs exactly the pillars that exist), and
// jointly with 5b: PIPE-2's "auth executes per redirect hop, not once for the whole call" plus
// AUTH-29's marker-CONSUMPTION side (5b produced the marker and routed consumption here), OBS-29 +
// CTX-16 (the preset forwards an instrumentation bundle and an operation name to the built pipeline),
// AUTH-11/AUTH-34/AUTH-36/AUTH-38/RETRY-2/RETRY-4 (a failing TokenProvider is not retried a second
// time by the enclosing API pipeline's retryStep, while regular API failures still retry normally).
import {describe, expect, test} from 'bun:test';
import {HttpStatusError, toHttpError} from '../body/http-status-error.js';
import type {Clock} from '../config/clock.js';
import {Request} from '../http/request.js';
import type {Response} from '../http/response.js';
import {IoError, TransportFailureError} from '../io/errors.js';
import {
  createInstrumentationBundle,
  type Span,
  type Tracer,
} from '../observability/tracing.js';
import {PipelineBuilder} from '../pipeline/builder.js';
import type {StepDescriptor} from '../pipeline/step.js';
import {CROSS_ORIGIN_MARKER_HEADER} from '../redirect/cross-origin.js';
import {REDIRECT_STEP_TYPE} from '../redirect/redirect-step.js';
import {withRedirect} from '../redirect/strip-marker-step.js';
import {retryAttempts} from '../retry/attempt-trail.js';
import {RETRY_STEP_TYPE} from '../retry/retry-step.js';
import {FakeTransport, countingResponse} from '../testing/fake-transport.js';
import {AUTH_STEP_TYPE} from './auth-step.js';
import {createBearerToken, type TokenProvider} from './credential.js';
import {createAuthDescriptor} from './descriptor.js';
import {standardResilience, type StandardResilienceOptions} from './preset.js';
import {createAuthRequirement} from './requirement.js';
import {LOGGING_STEP_TYPE} from '../observability/logging-step.js';

function aRequest(url = 'https://example.com/start'): Request {
  return Request.newBuilder().url(url).build();
}

const instantClock: Clock = {
  now: () => 0,
  monotonic: () => 0,
  sleep: () => Promise.resolve(),
};

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function withChallenge(
  status: number,
  headerValue: string,
): {response: Response; cancelCount: () => number} {
  const base = countingResponse(status);
  const response = base.response
    .newBuilder()
    .headers(
      base.response.headers
        .newBuilder()
        .setInbound('WWW-Authenticate', headerValue)
        .build(),
    )
    .build();
  return {response, cancelCount: base.cancelCount};
}

function oauthApiClient(
  transport: FakeTransport,
  provider: TokenProvider,
): ReturnType<typeof standardResilience> {
  return standardResilience(transport, {
    retry: {clock: instantClock, random: () => 0},
    auth: {
      credentials: {bearer: {provider}},
      tiers: {client: createAuthDescriptor([createAuthRequirement('OAUTH2')])},
      clock: instantClock,
    },
  });
}

// `FakeTransport` does not itself set a Location -- 5b's `decide()` reads it off `Response.headers`, so a
// scripted 3xx entry must carry one explicitly. `setInbound`, not `set`: Location is an inbound header.
function withLocation(response: Response, location: string): Response {
  return response
    .newBuilder()
    .headers(
      response.headers.newBuilder().setInbound('Location', location).build(),
    )
    .build();
}

function bearerOptions(): StandardResilienceOptions {
  return {
    auth: {
      credentials: {
        bearer: {
          provider: () => Promise.resolve(createBearerToken('tok', 60_000)),
        },
      },
      tiers: {client: createAuthDescriptor([createAuthRequirement('OAUTH2')])},
      clock: {now: () => 0},
    },
  };
}

describe('standardResilience', () => {
  test('installs the resilience pillars plus 5b’s marker guard and 7b logging (PIPE-24/PIPE-39)', () => {
    const runtime = standardResilience(
      new FakeTransport([countingResponse(200).response]),
      bearerOptions(),
    );
    const types = runtime.steps.map(step => step.type);

    expect(types).toContain(REDIRECT_STEP_TYPE);
    expect(types).toContain(RETRY_STEP_TYPE);
    expect(types).toContain(AUTH_STEP_TYPE);
    expect(types).toContain(LOGGING_STEP_TYPE);
    // redirectStep + its POST_AUTH marker guard + retryStep + authStep + loggingStep.
    expect(types).toHaveLength(5);
  });

  test('the pillars flatten in redirect-then-retry-then-auth-then-logging order (AUTH-27/PIPE-2)', () => {
    const runtime = standardResilience(
      new FakeTransport([countingResponse(200).response]),
      bearerOptions(),
    );
    const order = runtime.steps.map(step => step.stage);

    expect(order.indexOf('REDIRECT')).toBeLessThan(order.indexOf('RETRY'));
    expect(order.indexOf('RETRY')).toBeLessThan(order.indexOf('AUTH'));
    expect(order.indexOf('AUTH')).toBeLessThan(order.indexOf('LOGGING'));
  });

  test('NO_AUTH is the default when no auth option is supplied', async () => {
    const transport = new FakeTransport([countingResponse(200).response]);
    const runtime = standardResilience(transport);

    await runtime.send(aRequest('https://example.com'));

    expect(
      transport.calls[0]?.request.headers.get('Authorization'),
    ).toBeUndefined();
  });

  test('the default NO_AUTH step does not trip the HTTPS guard on a plain-HTTP call (AUTH-28)', async () => {
    const transport = new FakeTransport([countingResponse(200).response]);

    await standardResilience(transport).send(aRequest('http://example.com'));

    expect(transport.sendCount).toBe(1);
  });
});

describe('standardResilience with redirects (PIPE-2 + AUTH-29, jointly with 5b)', () => {
  test('joint conformance (PIPE-2 + AUTH-29): credential absent on the cross-origin hop, restamped on return to same-origin', async () => {
    const toCrossOrigin = withLocation(
      countingResponse(302).response,
      'https://evil.example/mid',
    );
    const backToSeedOrigin = withLocation(
      countingResponse(302).response,
      'https://example.com/final',
    );
    const finalHop = countingResponse(200);
    const transport = new FakeTransport([
      toCrossOrigin,
      backToSeedOrigin,
      finalHop.response,
    ]);

    const runtime = standardResilience(transport, bearerOptions());
    const response = await runtime.send(aRequest());

    expect(transport.calls).toHaveLength(3);
    // Seed hop: same-origin, stamped.
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'Bearer tok',
    );
    // Cross-origin hop: suppressed (AUTH-29).
    expect(
      transport.calls[1]?.request.headers.get('Authorization'),
    ).toBeUndefined();
    // Back to the seed origin: re-stamped, proving auth re-runs PER HOP (PIPE-2).
    expect(transport.calls[2]?.request.headers.get('Authorization')).toBe(
      'Bearer tok',
    );
    expect(response).toBe(finalHop.response);
  });
});

describe('the cross-origin marker is load-bearing on both sides (REDIR-11/AUTH-29)', () => {
  test('the internal cross-origin marker never reaches the wire (REDIR-11/AUTH-29)', async () => {
    const toCrossOrigin = withLocation(
      countingResponse(302).response,
      'https://evil.example/mid',
    );
    const transport = new FakeTransport([
      toCrossOrigin,
      countingResponse(200).response,
    ]);

    await standardResilience(transport, bearerOptions()).send(aRequest());

    for (const call of transport.calls) {
      expect(call.request.headers.has(CROSS_ORIGIN_MARKER_HEADER)).toBe(false);
    }
  });

  test('neither the redirect guard nor the marker check alone is sufficient -- both are independently necessary', async () => {
    // A minimal AUTH-stage step that IGNORES the cross-origin marker and always stamps -- standing in
    // for "what would happen if 5c's marker check were removed". With THIS step installed instead of the
    // real authStep(), the credential leaks onto the cross-origin hop, proving the marker suppresses
    // something observable rather than headers merely happening to come out empty.
    const leakyAuthStep: StepDescriptor = {
      type: Symbol('leaky-auth'),
      stage: 'AUTH',
      fn: (request, ctx) => {
        const stamped = request
          .newBuilder()
          .headers(
            request.headers
              .newBuilder()
              .set('Authorization', 'Bearer leaked')
              .build(),
          )
          .build();
        return ctx.next(stamped);
      },
    };
    const toCrossOrigin = withLocation(
      countingResponse(302).response,
      'https://evil.example/mid',
    );
    const transport = new FakeTransport([
      toCrossOrigin,
      countingResponse(200).response,
    ]);

    const runtime = withRedirect(new PipelineBuilder(transport))
      .append(leakyAuthStep)
      .build();
    await runtime.send(aRequest());

    // 5b's redirect step already strips Authorization unconditionally on every re-issue (REDIR-7), so
    // this variant demonstrates the OTHER half: a leaky auth step re-attaches a credential redirect just
    // stripped, proving 5b's stripping alone is not sufficient either. Both layers are load-bearing.
    expect(transport.calls[1]?.request.headers.get('Authorization')).toBe(
      'Bearer leaked',
    );
  });
});

describe('standardResilience logging options (Phase 7b)', () => {
  test('logging options pass through to the installed logging step', async () => {
    const {createLogger} = await import('../observability/logger.js');
    const events: string[] = [];
    const testLogger = createLogger((_level, fields) => {
      const name = fields.get('event');
      if (typeof name === 'string') events.push(name);
    });

    const transport = new FakeTransport([countingResponse(200).response]);
    const runtime = standardResilience(transport, {
      logging: {logger: testLogger, granularity: 'headers'},
    });

    await runtime.send(aRequest());

    expect(events).toEqual(['http.request', 'http.response']);
  });
});

describe('standardResilience instrumentation options (OBS-29, CTX-16)', () => {
  test('the supplied bundle opens one operation span per send, and the name reaches the step', async () => {
    const spanNames: string[] = [];
    const factoryNames: string[] = [];
    const span: Span = {
      isRecording: true,
      setAttribute: (): Span => span,
      recordException: (): Span => span,
      end: (): void => undefined,
    };
    const tracer: Tracer = {
      startSpan(name: string): Span {
        spanNames.push(name);
        return span;
      },
    };
    let seen: string | undefined;
    const probe: StepDescriptor = {
      type: Symbol('operation-name-probe'),
      stage: 'PRE_SERDE',
      fn: async (request, ctx) => {
        seen =
          'operationName' in ctx.context
            ? ctx.context.operationName
            : undefined;
        return ctx.next(request);
      },
    };

    const runtime = PipelineBuilder.seedFrom(
      standardResilience(
        new FakeTransport([
          countingResponse(200).response,
          countingResponse(200).response,
        ]),
        {
          instrumentation: createInstrumentationBundle(operationName => {
            factoryNames.push(operationName);
            return tracer;
          }),
          operationName: 'GetUser',
        },
      ),
      'flatten',
    )
      .append(probe)
      .build();

    await runtime.send(aRequest());
    await runtime.send(aRequest());

    // `Runtime.send()` asks the factory for the operation's own tracer once per call (OBS-29's 1:1
    // binding), and the LOGGING pillar asks for one labelled with CTX-16's operation name per attempt.
    expect(
      factoryNames.filter(name => name === 'http.client.operation'),
    ).toHaveLength(2);
    expect(factoryNames.filter(name => name === 'GetUser')).toHaveLength(2);
    expect(
      spanNames.filter(name => name === 'http.client.operation'),
    ).toHaveLength(2);
    expect(seen).toBe('GetUser');
  });
});

describe('standardResilience does not double-retry a failing token client (issue #184, AUTH-11)', () => {
  test('a 503 token endpoint retried by a token client makes 3 token requests (not 9) and 0 API requests', async () => {
    const tokenTransport = new FakeTransport(
      Array.from({length: 12}, () => countingResponse(503).response),
    );
    const apiTransport = new FakeTransport([countingResponse(200).response]);
    const tokenClient = standardResilience(tokenTransport, {
      retry: {clock: instantClock, random: () => 0},
    });
    let thrownByProvider: HttpStatusError | undefined;
    const apiClient = oauthApiClient(apiTransport, async () => {
      const response = await tokenClient.send(
        aRequest('https://idp.example/token'),
      );
      const httpError = await toHttpError(response);
      if (httpError !== null) {
        thrownByProvider = httpError;
        throw httpError;
      }
      return createBearerToken('never', 60_000);
    });

    const caught = await rejectionOf(
      apiClient.send(aRequest('https://api.example/v1/items')),
    );

    expect(thrownByProvider).toBeInstanceOf(HttpStatusError);
    expect(caught).toBe(thrownByProvider);
    expect((caught as HttpStatusError).status).toBe(503);
    expect(tokenTransport.sendCount).toBe(3);
    expect(apiTransport.sendCount).toBe(0);
    expect(retryAttempts(caught)).toEqual([]);
  });

  test('a TransportFailureError from the token client makes 3 token requests (not 9) and 0 API requests', async () => {
    const tokenErrors = Array.from(
      {length: 12},
      (_, index) => new TransportFailureError(`idp down #${String(index + 1)}`),
    );
    const tokenTransport = new FakeTransport(tokenErrors);
    const apiTransport = new FakeTransport([countingResponse(200).response]);
    const tokenClient = standardResilience(tokenTransport, {
      retry: {clock: instantClock, random: () => 0},
    });
    const apiClient = oauthApiClient(apiTransport, async () => {
      await tokenClient.send(aRequest('https://idp.example/token'));
      return createBearerToken('never', 60_000);
    });

    const caught = await rejectionOf(
      apiClient.send(aRequest('https://api.example/v1/items')),
    );

    expect(caught).toBe(tokenErrors[2]);
    expect(tokenTransport.sendCount).toBe(3);
    expect(apiTransport.sendCount).toBe(0);
    expect(retryAttempts(caught)).toEqual([]);
  });
});

describe('standardResilience treats frozen, sync, timeout, and wrapped TokenProvider errors as terminal (issue #184)', () => {
  test('a frozen error thrown by TokenProvider is treated as terminal without mutating or throwing', async () => {
    const frozen503 = new HttpStatusError(503, undefined, undefined);
    Object.freeze(frozen503);
    const frozenTransport = new TransportFailureError('frozen idp failure');
    Object.freeze(frozenTransport);
    let asyncCalls = 0;
    let syncCalls = 0;
    const apiTransport = new FakeTransport([countingResponse(200).response]);

    const asyncClient = oauthApiClient(apiTransport, () => {
      asyncCalls += 1;
      return Promise.reject(frozen503);
    });
    const syncClient = oauthApiClient(apiTransport, () => {
      syncCalls += 1;
      throw frozenTransport;
    });

    const caughtAsync = await rejectionOf(asyncClient.send(aRequest()));
    const caughtSync = await rejectionOf(syncClient.send(aRequest()));

    expect(caughtAsync).toBe(frozen503);
    expect(caughtSync).toBe(frozenTransport);
    expect(asyncCalls).toBe(1);
    expect(syncCalls).toBe(1);
    expect(apiTransport.sendCount).toBe(0);
  });

  test('a TimeoutError or wrapped IoError thrown by TokenProvider is treated as terminal', async () => {
    const timeout = new DOMException('token fetch timed out', 'TimeoutError');
    const wrapped = new Error('idp failure', {
      cause: new IoError('ECONNRESET'),
    });
    let timeoutCalls = 0;
    let wrappedCalls = 0;
    const apiTransport = new FakeTransport([countingResponse(200).response]);

    const timeoutClient = oauthApiClient(apiTransport, () => {
      timeoutCalls += 1;
      return Promise.reject(timeout);
    });
    const wrappedClient = oauthApiClient(apiTransport, () => {
      wrappedCalls += 1;
      return Promise.reject(wrapped);
    });

    expect(await rejectionOf(timeoutClient.send(aRequest()))).toBe(timeout);
    expect(await rejectionOf(wrappedClient.send(aRequest()))).toBe(wrapped);
    expect(timeoutCalls).toBe(1);
    expect(wrappedCalls).toBe(1);
    expect(apiTransport.sendCount).toBe(0);
  });
});

describe('standardResilience 401 forced refresh failure is not retried by the outer retry step (issue #184, AUTH-36)', () => {
  test('401 forced refresh failing with HttpStatusError(503) makes 3 token requests (not 9)', async () => {
    const tokenTransport = new FakeTransport(
      Array.from({length: 12}, () => countingResponse(503).response),
    );
    const tokenClient = standardResilience(tokenTransport, {
      retry: {clock: instantClock, random: () => 0},
    });
    const challenge401 = withChallenge(
      401,
      'Bearer realm="api", error="invalid_token"',
    );
    const apiTransport = new FakeTransport([
      countingResponse(200).response,
      challenge401.response,
      countingResponse(200).response,
    ]);
    let providerCalls = 0;
    let refreshError: HttpStatusError | undefined;
    const apiClient = oauthApiClient(apiTransport, async () => {
      providerCalls += 1;
      if (providerCalls === 1) return createBearerToken('stale-tok', 60_000);
      const res = await tokenClient.send(aRequest('https://idp.example/token'));
      const err = await toHttpError(res);
      if (err !== null) {
        refreshError = err;
        throw err;
      }
      return createBearerToken('never', 60_000);
    });

    await apiClient.send(aRequest('https://api.example/v1/prime'));
    const caught = await rejectionOf(
      apiClient.send(aRequest('https://api.example/v1/data')),
    );

    expect(refreshError).toBeInstanceOf(HttpStatusError);
    expect(caught).toBe(refreshError);
    expect(tokenTransport.sendCount).toBe(3);
    expect(apiTransport.sendCount).toBe(2);
    expect(challenge401.cancelCount()).toBe(1);
  });
});

describe('standardResilience 401 forced refresh transport failure is not retried (issue #184, AUTH-36)', () => {
  test('401 forced refresh failing with TransportFailureError makes 3 token requests (not 9)', async () => {
    const tokenErrors = Array.from(
      {length: 12},
      (_, index) =>
        new TransportFailureError(`refresh fail #${String(index + 1)}`),
    );
    const tokenTransport = new FakeTransport(tokenErrors);
    const tokenClient = standardResilience(tokenTransport, {
      retry: {clock: instantClock, random: () => 0},
    });
    const challenge401 = withChallenge(
      401,
      'Bearer realm="api", error="invalid_token"',
    );
    const apiTransport = new FakeTransport([
      countingResponse(200).response,
      challenge401.response,
      countingResponse(200).response,
    ]);
    let providerCalls = 0;
    const apiClient = oauthApiClient(apiTransport, async () => {
      providerCalls += 1;
      if (providerCalls === 1) return createBearerToken('stale-tok', 60_000);
      await tokenClient.send(aRequest('https://idp.example/token'));
      return createBearerToken('never', 60_000);
    });

    await apiClient.send(aRequest('https://api.example/v1/prime'));
    const caught = await rejectionOf(
      apiClient.send(aRequest('https://api.example/v1/data')),
    );

    expect(caught).toBe(tokenErrors[2]);
    expect(tokenTransport.sendCount).toBe(3);
    expect(apiTransport.sendCount).toBe(2);
    expect(challenge401.cancelCount()).toBe(1);
  });
});

describe('standardResilience coalescing, recovery, and normal API retries (issue #184, AUTH-11/RETRY-2)', () => {
  test('concurrent callers coalesced onto one failing token fetch neither double-retry nor cache the failure', async () => {
    const failure = new TransportFailureError('idp temporarily unreachable');
    let fail = true;
    let providerCalls = 0;
    const apiOk = countingResponse(200).response;
    const apiTransport = new FakeTransport([apiOk]);
    const apiClient = oauthApiClient(apiTransport, async () => {
      providerCalls += 1;
      await Promise.resolve();
      if (fail) throw failure;
      return createBearerToken('recovered-tok', 60_000);
    });

    const [first, second] = await Promise.all([
      rejectionOf(apiClient.send(aRequest('https://api.example/v1/a'))),
      rejectionOf(apiClient.send(aRequest('https://api.example/v1/b'))),
    ]);

    expect(first).toBe(failure);
    expect(second).toBe(failure);
    expect(providerCalls).toBe(1);
    expect(apiTransport.sendCount).toBe(0);

    // AUTH-11: the failure was not cached, so a subsequent call retries the provider and succeeds.
    fail = false;
    const recovered = await apiClient.send(
      aRequest('https://api.example/v1/c'),
    );
    expect(recovered).toBe(apiOk);
    expect(providerCalls).toBe(2);
    expect(apiTransport.calls[0]?.request.headers.get('Authorization')).toBe(
      'Bearer recovered-tok',
    );
  });

  test('regular API TransportFailureError and 503 responses are STILL retried normally', async () => {
    const ok = countingResponse(200).response;
    const apiTransport = new FakeTransport([
      new TransportFailureError('api socket reset'),
      countingResponse(503).response,
      ok,
    ]);
    let providerCalls = 0;
    const apiClient = oauthApiClient(apiTransport, () => {
      providerCalls += 1;
      return Promise.resolve(createBearerToken('valid-tok', 60_000));
    });

    const response = await apiClient.send(
      aRequest('https://api.example/v1/ok'),
    );

    expect(response).toBe(ok);
    expect(apiTransport.sendCount).toBe(3);
    expect(providerCalls).toBe(1);
  });
});
