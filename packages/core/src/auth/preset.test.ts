// SPDX-License-Identifier: MIT
// packages/core/src/auth/preset.test.ts
// Exercises: PIPE-24 ("installs into empty pillar slots only" -- true by construction, since the preset
// always starts from a fresh PipelineBuilder), PIPE-39 (installs exactly the pillars that exist), and
// jointly with 5b: PIPE-2's "auth executes per redirect hop, not once for the whole call" plus
// AUTH-29's marker-CONSUMPTION side (5b produced the marker and routed consumption here), OBS-29 +
// CTX-16 (the preset forwards an instrumentation bundle and an operation name to the built pipeline).
import {describe, expect, test} from 'bun:test';
import {Headers} from '../http/headers.js';
import {Request} from '../http/request.js';
import type {Response} from '../http/response.js';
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
import {RETRY_STEP_TYPE} from '../retry/retry-step.js';
import {FakeTransport, countingResponse} from '../testing/fake-transport.js';
import {AUTH_STEP_TYPE} from './auth-step.js';
import {
  ApiKeyCredential,
  BasicCredential,
  DigestCredential,
  createBearerToken,
} from './credential.js';
import {createAuthDescriptor} from './descriptor.js';
import {standardResilience, type StandardResilienceOptions} from './preset.js';
import {createAuthRequirement} from './requirement.js';
import {LOGGING_STEP_TYPE} from '../observability/logging-step.js';

function aRequest(url = 'https://example.com/start'): Request {
  return Request.newBuilder().url(url).build();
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

function bearerAuth(): NonNullable<StandardResilienceOptions['auth']> {
  return {
    credentials: {
      bearer: {
        provider: () => Promise.resolve(createBearerToken('tok', 60_000)),
      },
    },
    tiers: {client: createAuthDescriptor([createAuthRequirement('OAUTH2')])},
    clock: {now: () => 0},
  };
}

function bearerOptions(): StandardResilienceOptions {
  return {auth: bearerAuth()};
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

function redirectChain(
  locations: readonly string[],
  terminal: readonly Response[] = [countingResponse(200).response],
): FakeTransport {
  return new FakeTransport([
    ...locations.map(loc => withLocation(countingResponse(302).response, loc)),
    ...terminal,
  ]);
}

function withWwwAuthenticate(
  response: Response,
  headerValue: string,
): Response {
  return response
    .newBuilder()
    .headers(
      response.headers
        .newBuilder()
        .setInbound('WWW-Authenticate', headerValue)
        .build(),
    )
    .build();
}

const BOOMERANG_HOPS = [
  'https://evil.test/x',
  'https://api.example.com/admin/export',
] as const;
const SAME_ORIGIN_HOPS = [
  'https://api.example.com/mid',
  'https://api.example.com/final',
] as const;

describe('standardResilience with redirects (PIPE-2 + AUTH-29, jointly with 5b)', () => {
  test('joint conformance (PIPE-2): same-origin chain re-stamps credentials on every hop', async () => {
    const finalHop = countingResponse(200);
    const transport = redirectChain(SAME_ORIGIN_HOPS, [finalHop.response]);

    const response = await standardResilience(transport, bearerOptions()).send(
      aRequest('https://api.example.com/start'),
    );

    expect(transport.calls).toHaveLength(3);
    // Every hop stays on the seed origin: redirect strips Authorization (REDIR-7) and authStep
    // re-stamps it on every hop, proving auth executes PER HOP (PIPE-2).
    for (const call of transport.calls) {
      expect(call.request.headers.get('Authorization')).toBe('Bearer tok');
    }
    expect(response).toBe(finalHop.response);
  });

  test('joint conformance (AUTH-29, issue #189): cross-origin suppression stays sticky on return to seed origin', async () => {
    const finalHop = countingResponse(200);
    const transport = redirectChain(BOOMERANG_HOPS, [finalHop.response]);

    const response = await standardResilience(transport, bearerOptions()).send(
      aRequest('https://api.example.com/start'),
    );

    expect(transport.calls).toHaveLength(3);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'Bearer tok',
    );
    expect(
      transport.calls[1]?.request.headers.get('Authorization'),
    ).toBeUndefined();
    expect(
      transport.calls[2]?.request.headers.get('Authorization'),
    ).toBeUndefined();
    for (const call of transport.calls) {
      expect(call.request.headers.has(CROSS_ORIGIN_MARKER_HEADER)).toBe(false);
    }
    expect(response).toBe(finalHop.response);
  });
});

describe('standardResilience sticky cross-origin: API key (issue #189)', () => {
  test('API key (custom header) is suppressed on A -> B -> A and stamped on A -> A -> A', async () => {
    const options: StandardResilienceOptions = {
      auth: {
        credentials: {
          apiKey: {
            credential: new ApiKeyCredential('KEY-SECRET'),
            headerName: 'X-Api-Key',
          },
        },
        tiers: {
          client: createAuthDescriptor([createAuthRequirement('API_KEY')]),
        },
      },
    };
    const boomerang = redirectChain(BOOMERANG_HOPS);
    await standardResilience(boomerang, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(boomerang.calls[0]?.request.headers.get('X-Api-Key')).toBe(
      'KEY-SECRET',
    );
    expect(
      boomerang.calls[1]?.request.headers.get('X-Api-Key'),
    ).toBeUndefined();
    expect(
      boomerang.calls[2]?.request.headers.get('X-Api-Key'),
    ).toBeUndefined();

    const sameOrigin = redirectChain(SAME_ORIGIN_HOPS);
    await standardResilience(sameOrigin, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(sameOrigin.calls[2]?.request.headers.get('X-Api-Key')).toBe(
      'KEY-SECRET',
    );
  });
});

describe('standardResilience sticky cross-origin: Basic (issue #189)', () => {
  test('Basic 401 challenge is NOT answered after A -> B -> A, but IS answered on A -> A -> A', async () => {
    const options: StandardResilienceOptions = {
      auth: {
        credentials: {basic: new BasicCredential('alice', 'hunter2')},
        tiers: {client: createAuthDescriptor([createAuthRequirement('BASIC')])},
      },
    };
    const challenge = countingResponse(401);
    const boomerang = redirectChain(BOOMERANG_HOPS, [
      withWwwAuthenticate(challenge.response, 'Basic realm="api"'),
      countingResponse(200).response,
    ]);
    const res = await standardResilience(boomerang, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(boomerang.sendCount).toBe(3);
    expect(res.status.code).toBe(401);
    expect(challenge.cancelCount()).toBe(0);

    const sameOrigin = redirectChain(SAME_ORIGIN_HOPS, [
      withWwwAuthenticate(countingResponse(401).response, 'Basic realm="api"'),
      countingResponse(200).response,
    ]);
    const ok = await standardResilience(sameOrigin, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(sameOrigin.sendCount).toBe(4);
    expect(ok.status.code).toBe(200);
    expect(
      sameOrigin.calls[3]?.request.headers.get('Authorization'),
    ).toStartWith('Basic ');
  });
});

describe('standardResilience sticky cross-origin: Digest and challengeHook (issue #189)', () => {
  test('Digest 401 challenge is NOT answered after A -> B -> A, but IS answered on A -> A -> A', async () => {
    const options: StandardResilienceOptions = {
      auth: {
        credentials: {digest: new DigestCredential('alice', 'hunter2')},
        tiers: {
          client: createAuthDescriptor([createAuthRequirement('DIGEST')]),
        },
      },
    };
    const wwwAuth =
      'Digest realm="api", nonce="abc123", qop="auth", algorithm=SHA-256';
    const challenge = countingResponse(401);
    const boomerang = redirectChain(BOOMERANG_HOPS, [
      withWwwAuthenticate(challenge.response, wwwAuth),
      countingResponse(200).response,
    ]);
    const res = await standardResilience(boomerang, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(boomerang.sendCount).toBe(3);
    expect(res.status.code).toBe(401);
    expect(challenge.cancelCount()).toBe(0);

    const sameOrigin = redirectChain(SAME_ORIGIN_HOPS, [
      withWwwAuthenticate(countingResponse(401).response, wwwAuth),
      countingResponse(200).response,
    ]);
    const ok = await standardResilience(sameOrigin, options).send(
      aRequest('https://api.example.com/start'),
    );
    expect(sameOrigin.sendCount).toBe(4);
    expect(ok.status.code).toBe(200);
    expect(
      sameOrigin.calls[3]?.request.headers.get('Authorization'),
    ).toStartWith('Digest ');
  });

  test('custom challengeHook is NOT invoked on a 401 after A -> B -> A', async () => {
    let hookCalls = 0;
    const transport = redirectChain(BOOMERANG_HOPS, [
      withWwwAuthenticate(countingResponse(401).response, 'Bearer realm="api"'),
      countingResponse(200).response,
    ]);
    const res = await standardResilience(transport, {
      auth: {
        ...bearerAuth(),
        challengeHook: (_res, req) => {
          hookCalls += 1;
          return Promise.resolve(req);
        },
      },
    }).send(aRequest('https://api.example.com/start'));

    expect(res.status.code).toBe(401);
    expect(hookCalls).toBe(0);
    expect(transport.sendCount).toBe(3);
  });
});

describe('standardResilience sticky cross-origin: multi-hop and retries (issue #189)', () => {
  test('A -> B -> B -> A and retries on hop 4 stay credential-free; caller headers stay stripped', async () => {
    const transport = redirectChain(
      [
        'https://evil.test/one',
        'https://evil.test/two',
        'https://api.example.com/admin/export',
      ],
      [countingResponse(503).response, countingResponse(200).response],
    );
    const seed = Request.newBuilder()
      .url('https://api.example.com/start')
      .headers(
        Headers.newBuilder()
          .add('Cookie', 'sid=caller')
          .add('Proxy-Authorization', 'Basic cHJveHk=')
          .build(),
      )
      .build();
    const runtime = standardResilience(transport, {
      ...bearerOptions(),
      retry: {
        settings: {maxAttempts: 2},
        delayOverride: () => 0,
      },
    });
    const res = await runtime.send(seed);

    expect(res.status.code).toBe(200);
    expect(transport.calls).toHaveLength(5);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'Bearer tok',
    );
    expect(transport.calls[0]?.request.headers.get('Cookie')).toBe(
      'sid=caller',
    );
    for (const hop of transport.calls.slice(1)) {
      expect(hop.request.headers.get('Authorization')).toBeUndefined();
      expect(hop.request.headers.get('Cookie')).toBeUndefined();
      expect(hop.request.headers.get('Proxy-Authorization')).toBeUndefined();
      expect(hop.request.headers.has(CROSS_ORIGIN_MARKER_HEADER)).toBe(false);
    }
  });
});

describe('standardResilience sticky cross-origin: scheme bounce (issue #189)', () => {
  test('HTTPS -> HTTP (allowed) -> HTTPS keeps credentials suppressed on return to HTTPS', async () => {
    const transport = redirectChain([
      'http://api.example.com/mid',
      'https://api.example.com/admin/export',
    ]);
    await standardResilience(transport, {
      ...bearerOptions(),
      redirect: {allowSchemeDowngrade: true},
    }).send(aRequest('https://api.example.com/start'));

    expect(transport.calls).toHaveLength(3);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'Bearer tok',
    );
    expect(
      transport.calls[1]?.request.headers.get('Authorization'),
    ).toBeUndefined();
    expect(
      transport.calls[2]?.request.headers.get('Authorization'),
    ).toBeUndefined();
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
