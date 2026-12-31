// SPDX-License-Identifier: MIT
// packages/core/src/pipeline/runtime.test.ts
// Exercises: PIPE-9 (an empty pipeline dispatches directly, no cursor/context allocated), PIPE-10 (each
// send() allocates its own per-call state, interleaved calls share none of it, and the built step view is
// frozen and copied), PIPE-11 (per-call mutable state lives on the cursor, never on the runtime), PIPE-14
// (a substituted request reaches the wire, and is what the exchange context is built from), PIPE-25
// (get steps() exposes the flattened, immutable array), PIPE-26 (Runtime itself satisfies the Transport SPI
// with one send() method, and nests inside another pipeline with the caller's options intact), PIPE-27
// (close() never touches the wrapped transport), CTX-17's positive half (the first store entry is installed
// by the first promotion), CTX-1/2/3/6 (exchangeSource pins the call key and instrumentation when it
// rebuilds), OBS-22/OBS-23 (the caller's active span and diagnostic fields are what they were once
// send() settles, either way), OBS-29 (one operation span per send, ended exactly once even when end()
// throws, and a second send gets its own), CTX-11 (a throwing tracerFactory leaks no store entry),
// CTX-16 (the pipeline's operation name reaches the request context), AUTH-4/AUTH-5/AUTH-6 (a pipeline
// without an AUTH-stage step rejects calls whose effective auth requirement has no anonymous alternative
// with AuthResolutionError before running any step or transport, while preserving nested Runtime auth)
import {describe, expect, test} from 'bun:test';
import {AUTH_STEP_TYPE, authStep} from '../auth/auth-step.js';
import {ApiKeyCredential} from '../auth/credential.js';
import {createAuthDescriptor} from '../auth/descriptor.js';
import {AuthResolutionError} from '../auth/errors.js';
import {createAuthRequirement} from '../auth/requirement.js';
import {
  createRequestContext,
  type ExecutionContext,
} from '../context/context.js';
import {contextStore} from '../context/store.js';
import {Protocol} from '../http/protocol.js';
import {Request} from '../http/request.js';
import {RequestOptions} from '../http/request-options.js';
import {Response} from '../http/response.js';
import {Status} from '../http/status.js';
import {invariant} from '../invariant.js';
import {
  getDiagnosticContext,
  pushDiagnosticFields,
} from '../observability/diagnostic-context.js';
import {
  NOOP_SPAN,
  createInstrumentationBundle,
  getActiveSpan,
  type Span,
  type Tracer,
} from '../observability/tracing.js';
import {retryStep} from '../retry/retry-step.js';
import type {Transport} from '../seams/transport.js';
import {PipelineBuilder} from './builder.js';
import {createRuntime, exchangeSource} from './runtime.js';
import type {Step, StepDescriptor} from './step.js';

function aRequest(url: string): Request {
  return Request.newBuilder().url(url).build();
}

function aResponse(status: number): Response {
  return Response.newBuilder()
    .request(aRequest('https://example.com'))
    .protocol(Protocol.HTTP_1_1)
    .status(Status.of(status))
    .build();
}

class RecordingTransport implements Transport {
  readonly calls: {
    request: Request;
    options: RequestOptions | undefined;
    signal: AbortSignal | undefined;
  }[] = [];
  closeCalls = 0;
  #response: Response;

  constructor(response: Response) {
    this.#response = response;
  }

  send(
    request: Request,
    options?: RequestOptions,
    signal?: AbortSignal,
  ): Promise<Response> {
    this.calls.push({request, options, signal});
    return Promise.resolve(this.#response);
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

// No `afterEach(() => contextStore.clear())`: the singleton is shared by every test file in the run, so a
// blanket clear wipes entries a sibling installed (4a's plan forbids it by name; testing.md:50,52). Nothing
// here needs one -- `Runtime.send()` evicts its own entry in a `finally`, on the success and the throw path.

describe('Runtime.send empty pipeline (PIPE-9)', () => {
  test('dispatches directly to the terminal transport, threading options and signal, no context installed', async () => {
    const canned = aResponse(200);
    const transport = new RecordingTransport(canned);
    const runtime = createRuntime([], transport);
    const request = aRequest('https://example.com/a');
    const signal = new AbortController().signal;
    const sizeBefore = contextStore.size;

    const response = await runtime.send(request, undefined, signal);

    expect(response).toBe(canned);
    expect(transport.calls).toEqual([{request, options: undefined, signal}]);
    // A delta, not an absolute size: `contextStore` is process-wide, so a sibling test file sharing the
    // process must not be able to turn this assertion red (styleguide 11.7 -- tests survive any order).
    expect(contextStore.size).toBe(sizeBefore);
  });
});

describe('Runtime.send context-store wiring (CTX-17, CTX-8)', () => {
  test('installs a RequestContext before dispatch, then evicts it after the call resolves', async () => {
    let observed: ExecutionContext | undefined;
    const step: Step = async (_request, ctx) => {
      observed = contextStore.get(ctx.context.key);
      return ctx.next();
    };
    const descriptor: StepDescriptor = {
      type: Symbol('probe'),
      stage: 'PRE_LOGGING',
      fn: step,
    };
    const runtime = createRuntime(
      [descriptor],
      new RecordingTransport(aResponse(200)),
    );

    const response = await runtime.send(aRequest('https://example.com'));

    invariant(
      observed !== undefined,
      'the step must have observed an installed context',
    );
    expect(observed.kind).toBe('request');
    expect(contextStore.get(observed.key)).toBeUndefined(); // evicted in send()'s finally
    expect(response.status.code).toBe(200);
  });

  test('evicts the installed context even when a step throws', async () => {
    let observedKey: symbol | undefined;

    // eslint-disable-next-line @typescript-eslint/require-await -- throwing before any await IS the case under test: PIPE-29/30 hold structurally because an `async` step body that throws synchronously still surfaces as a rejected promise. `Promise.reject` would exercise something else. Revisit if a step ever throws through a real await.
    const step: Step = async (_request, ctx) => {
      observedKey = ctx.context.key;
      throw new Error('boom');
    };
    const descriptor: StepDescriptor = {
      type: Symbol('throws'),
      stage: 'PRE_LOGGING',
      fn: step,
    };
    const runtime = createRuntime(
      [descriptor],
      new RecordingTransport(aResponse(200)),
    );

    const rejection: unknown = await runtime
      .send(aRequest('https://example.com'))
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe('boom');
    invariant(
      observedKey !== undefined,
      'the step must have run and captured its call key',
    );
    expect(contextStore.get(observedKey)).toBeUndefined();
  });
});

describe('exchangeSource (PIPE-14, CTX-1, CTX-2, CTX-3, CTX-6)', () => {
  // Tested directly rather than by spying on `contextStore.install`: the exchange context is evicted in
  // `send()`'s own `finally`, so observing it end-to-end would mean patching a method on the process-wide
  // singleton -- a mock of an owned interface (styleguide 11.3) that also leaks across test files sharing
  // the process if a run is ever parallelised. `exchangeSource` is a pure function; the end-to-end half that
  // remains observable (the substituted request is what actually reached the wire) is asserted below.
  test('returns the SAME context object when no step substituted the request', () => {
    const request = aRequest('https://example.com');
    const context = createRequestContext(request, {operationName: 'GetWidget'});

    expect(exchangeSource(context, request)).toBe(context);
  });

  test('rebuilds around the substituted request, pinning the same key and instrumentation', () => {
    const original = aRequest('https://example.com/original');
    const substituted = aRequest('https://example.com/substituted');
    const context = createRequestContext(original, {
      operationName: 'GetWidget',
    });

    const rebuilt = exchangeSource(context, substituted);

    expect(rebuilt.request).toBe(substituted);
    expect(rebuilt.key).toBe(context.key); // CTX-3: one call key for the whole chain
    expect(rebuilt.instrumentation).toBe(context.instrumentation); // CTX-2: carried forward by reference
    expect(rebuilt.operationName).toBe('GetWidget');
  });
});

describe('Runtime.send request substitution reaches the wire (PIPE-14)', () => {
  test('the transport receives the substituted request, not the original', async () => {
    const original = aRequest('https://example.com/original');
    const substituted = aRequest('https://example.com/substituted');
    const substituteStep: Step = async (_request, ctx) => ctx.next(substituted);
    const descriptor: StepDescriptor = {
      type: Symbol('substitute'),
      stage: 'PRE_LOGGING',
      fn: substituteStep,
    };
    const transport = new RecordingTransport(aResponse(200));

    await createRuntime([descriptor], transport).send(original);

    expect(transport.calls[0]?.request).toBe(substituted);
  });
});

describe('Runtime concurrency (PIPE-10, PIPE-11)', () => {
  test("two interleaved sends never observe each other's in-flight request", async () => {
    const transport = new RecordingTransport(aResponse(200));
    const rewrite: Step = async (request, ctx) => {
      await Promise.resolve(); // hand the event loop over, so both drives are mid-flight at once
      return ctx.next(aRequest(`${request.url.href}rewritten`));
    };
    const descriptor: StepDescriptor = {
      type: Symbol('rewrite'),
      stage: 'PRE_LOGGING',
      fn: rewrite,
    };
    const runtime = createRuntime([descriptor], transport);

    await Promise.all([
      runtime.send(aRequest('https://example.com/a/')),
      runtime.send(aRequest('https://example.com/b/')),
    ]);

    // PIPE-11: per-call mutable state lives on the per-call cursor, so one call's substituted request
    // (PIPE-14 makes it stick for the rest of *that* call) cannot leak into the other's dispatch.
    expect(transport.calls.map(call => call.request.url.href).sort()).toEqual([
      'https://example.com/a/rewritten',
      'https://example.com/b/rewritten',
    ]);
  });
});

describe('Runtime.steps (PIPE-25)', () => {
  test('exposes the exact flattened array it was constructed with', () => {
    const descriptor: StepDescriptor = {
      type: Symbol('probe'),
      stage: 'PRE_LOGGING',
      fn: async (_r, ctx) => ctx.next(),
    };
    const runtime = createRuntime(
      [descriptor],
      new RecordingTransport(aResponse(200)),
    );

    expect(runtime.steps).toEqual([descriptor]);
  });

  test('the exposed view is frozen', () => {
    const runtime = createRuntime([], new RecordingTransport(aResponse(200)));

    expect(Object.isFrozen(runtime.steps)).toBe(true);
  });

  test("copies the caller's array, so a later mutation of it cannot reach the built runtime", () => {
    const descriptor: StepDescriptor = {
      type: Symbol('probe'),
      stage: 'PRE_LOGGING',
      fn: async (_r, ctx) => ctx.next(),
    };
    const source: StepDescriptor[] = [descriptor];
    const runtime = createRuntime(
      source,
      new RecordingTransport(aResponse(200)),
    );

    source.push({...descriptor, type: Symbol('smuggled')});

    // PIPE-10: immutable after construction, and not by caller discipline.
    expect(runtime.steps).toEqual([descriptor]);
  });
});

describe('Runtime as a nested transport (PIPE-26)', () => {
  test("a built pipeline stands in as another pipeline's transport, options and signal surviving both hops", async () => {
    const transport = new RecordingTransport(aResponse(200));
    const log: string[] = [];
    const probe =
      (label: string): Step =>
      async (_request, ctx) => {
        log.push(`enter:${label}`);
        const response = await ctx.next();
        log.push(`exit:${label}`);
        return response;
      };
    const inner = createRuntime(
      [{type: Symbol('inner'), stage: 'PRE_SERDE', fn: probe('inner')}],
      transport,
    );
    const outer = createRuntime(
      [{type: Symbol('outer'), stage: 'PRE_REDIRECT', fn: probe('outer')}],
      inner,
    );
    const options = RequestOptions.EMPTY;
    const signal = new AbortController().signal;

    await outer.send(aRequest('https://example.com'), options, signal);

    expect(log).toEqual([
      'enter:outer',
      'enter:inner',
      'exit:inner',
      'exit:outer',
    ]);
    // PIPE-26: "options survive the indirection" -- through the outer cursor, the nested runtime's own
    // send(), and its cursor, reaching the terminal transport as the same references the caller passed.
    expect(transport.calls[0]?.options).toBe(options);
    expect(transport.calls[0]?.signal).toBe(signal);
  });
});

describe('Runtime.close (PIPE-27)', () => {
  test('never calls the underlying transport close', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const runtime = createRuntime([], transport);

    await runtime.close();

    expect(transport.closeCalls).toBe(0);
  });
});
/** A tracer recording the whole lifecycle of every span it opens. */
function recordingTracer(): {
  tracer: Tracer;
  spans: {name: string; ended: number; exceptions: unknown[]}[];
} {
  const spans: {name: string; ended: number; exceptions: unknown[]}[] = [];
  const tracer: Tracer = {
    startSpan(name: string): Span {
      const record = {name, ended: 0, exceptions: [] as unknown[]};
      spans.push(record);
      const span: Span = {
        isRecording: true,
        setAttribute(): Span {
          return span;
        },
        recordException(error: unknown): Span {
          record.exceptions.push(error);
          return span;
        },
        end(): void {
          record.ended += 1;
        },
      };
      return span;
    },
  };
  return {tracer, spans};
}

/** A step that does nothing but advance, so the pipeline is non-empty (PIPE-9's other branch). */
function passthroughStep(): StepDescriptor {
  return {
    type: Symbol('passthrough'),
    stage: 'PRE_REDIRECT',
    fn: (request, ctx) => ctx.next(request),
  };
}

function runtimeWith(
  tracer: Tracer,
  transport: Transport,
  steps: readonly StepDescriptor[] = [passthroughStep()],
): ReturnType<typeof createRuntime> {
  return createRuntime(steps, transport, {
    instrumentation: createInstrumentationBundle(() => tracer),
  });
}

describe('the per-operation span: opened once, ended once (OBS-29)', () => {
  test('one span is opened per send() and ended exactly once on success', async () => {
    const {tracer, spans} = recordingTracer();
    const transport = new RecordingTransport(aResponse(200));

    await runtimeWith(tracer, transport).send(aRequest('https://example.com'));

    expect(spans.length).toBe(1);
    expect(spans[0]?.ended).toBe(1);
    expect(spans[0]?.exceptions).toEqual([]);
  });

  test('a failing drive records the exception and still ends the span exactly once', async () => {
    const {tracer, spans} = recordingTracer();
    const boom = new Error('boom');
    const failing: StepDescriptor = {
      type: Symbol('failing'),
      stage: 'PRE_REDIRECT',
      fn: () => Promise.reject(boom),
    };

    const thrown = await runtimeWith(
      tracer,
      new RecordingTransport(aResponse(200)),
      [failing],
    )
      .send(aRequest('https://example.com'))
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(thrown).toBe(boom);

    expect(spans.length).toBe(1);
    expect(spans[0]?.ended).toBe(1);
    expect(spans[0]?.exceptions).toEqual([boom]);
  });
});

describe('the per-operation span: 1:1 with a logical operation (OBS-29)', () => {
  test('a re-drive inside the pillars does NOT open a second operation span (PIPE-2)', async () => {
    const {tracer, spans} = recordingTracer();
    const transport = new RecordingTransport(aResponse(200));
    // Forks twice, the way RETRY and REDIRECT do. OBS-29's 1:1 binding is exactly what this asserts:
    // two transmissions, one logical operation, one span.
    const forking: StepDescriptor = {
      type: Symbol('forking'),
      stage: 'RETRY',
      fn: async (request, ctx) => {
        invariant(ctx.fork !== undefined, 'pillar stage expected');
        await ctx.fork()(request);
        return ctx.fork()(request);
      },
    };

    await runtimeWith(tracer, transport, [forking]).send(
      aRequest('https://example.com'),
    );

    expect(transport.calls.length).toBe(2);
    expect(spans.length).toBe(1);
    expect(spans[0]?.ended).toBe(1);
  });

  test('a nested Runtime used as a transport opens no second span (PIPE-26)', async () => {
    const {tracer, spans} = recordingTracer();
    const inner = runtimeWith(tracer, new RecordingTransport(aResponse(200)));

    await runtimeWith(tracer, inner).send(aRequest('https://example.com'));

    expect(spans.length).toBe(1);
    expect(spans[0]?.ended).toBe(1);
  });

  test('an empty pipeline opens no span at all (PIPE-9)', async () => {
    const {tracer, spans} = recordingTracer();
    await runtimeWith(tracer, new RecordingTransport(aResponse(200)), []).send(
      aRequest('https://example.com'),
    );
    expect(spans).toEqual([]);
  });

  test('no instrumentation override means no tracer and no throw', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const response = await createRuntime(
      [
        {
          type: Symbol('plain'),
          stage: 'PRE_REDIRECT',
          fn: (request, ctx) => ctx.next(request),
        },
      ],
      transport,
    ).send(aRequest('https://example.com'));
    expect(response.status.code).toBe(200);
  });
});

describe('async-context hygiene across send() (OBS-22, OBS-23, OBS-29)', () => {
  test('the caller observes no active span after `await send()` resolves', async () => {
    const {tracer} = recordingTracer();
    expect(getActiveSpan()).toBe(NOOP_SPAN);

    await runtimeWith(tracer, new RecordingTransport(aResponse(200))).send(
      aRequest('https://example.com'),
    );

    expect(getActiveSpan()).toBe(NOOP_SPAN);
  });

  test('the caller observes no active span after `await send()` rejects', async () => {
    const {tracer} = recordingTracer();
    const failing: StepDescriptor = {
      type: Symbol('failing'),
      stage: 'PRE_REDIRECT',
      fn: () => Promise.reject(new Error('boom')),
    };

    await runtimeWith(tracer, new RecordingTransport(aResponse(200)), [failing])
      .send(aRequest('https://example.com'))
      .then(
        () => undefined,
        () => undefined,
      );

    expect(getActiveSpan()).toBe(NOOP_SPAN);
  });

  test('diagnostic fields a step pushed do not outlive the call (OBS-23)', async () => {
    const pushing: StepDescriptor = {
      type: Symbol('pushing'),
      stage: 'PRE_REDIRECT',
      fn: (request, ctx) => {
        // What `activateSpanForCorrelation` does inside the LOGGING pillar step: a handle-based push
        // whose restore runs in a later continuation and therefore never reaches this caller.
        pushDiagnosticFields({'trace.id': 't-leaked', 'span.id': 's-leaked'});
        return ctx.next(request);
      },
    };

    await runtimeWith(
      recordingTracer().tracer,
      new RecordingTransport(aResponse(200)),
      [pushing],
    ).send(aRequest('https://example.com'));

    expect(getDiagnosticContext(null)).toEqual({});
  });

  test('a second send() on the same runtime opens its own operation span (OBS-29)', async () => {
    const {tracer, spans} = recordingTracer();
    const runtime = runtimeWith(tracer, new RecordingTransport(aResponse(200)));

    await runtime.send(aRequest('https://example.com/one'));
    await runtime.send(aRequest('https://example.com/two'));

    expect(spans.length).toBe(2);
    expect(spans.map(span => span.ended)).toEqual([1, 1]);
  });
});

describe('store and span hygiene on a failing tracer (CTX-11, OBS-29)', () => {
  test('a throwing tracerFactory leaves the context store the size it found it', async () => {
    const boom = new Error('tracer down');
    const runtime = createRuntime(
      [passthroughStep()],
      new RecordingTransport(aResponse(200)),
      {
        instrumentation: createInstrumentationBundle(() => {
          throw boom;
        }),
      },
    );

    const before = contextStore.size;
    const thrown = await runtime.send(aRequest('https://example.com')).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBe(boom);
    expect(contextStore.size).toBe(before);
  });

  test('an end() that throws on the success path is not called a second time', async () => {
    let ends = 0;
    const endFailed = new Error('end failed');
    const exceptions: unknown[] = [];
    const span: Span = {
      isRecording: true,
      setAttribute(): Span {
        return span;
      },
      recordException(error: unknown): Span {
        exceptions.push(error);
        return span;
      },
      end(): void {
        ends += 1;
        throw endFailed;
      },
    };

    const thrown = await runtimeWith(
      {startSpan: () => span},
      new RecordingTransport(aResponse(200)),
    )
      .send(aRequest('https://example.com'))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(thrown).toBe(endFailed);
    expect(ends).toBe(1);
    expect(exceptions).toEqual([endFailed]);
  });
});

async function captureRejection(promise: Promise<Response>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function apiKeyAuthStep(): StepDescriptor {
  return authStep({
    credentials: {
      apiKey: {credential: new ApiKeyCredential('secret-key')},
    },
    tiers: {
      client: createAuthDescriptor([createAuthRequirement('NO_AUTH')]),
    },
  });
}

describe('Runtime.send auth-requirement guard: empty pipeline (AUTH-6)', () => {
  test('empty pipeline rejects operationAuth requiring authentication before touching the transport', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const runtime = new PipelineBuilder(transport).build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();
    const sizeBefore = contextStore.size;

    const thrown = await captureRejection(
      runtime.send(aRequest('https://api.example.com/secret'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    const error = thrown as AuthResolutionError;
    expect(error.requiredSchemes).toEqual(['OAUTH2']);
    expect(error.availableSchemes).toEqual([]);
    expect(transport.calls.length).toBe(0);
    expect(contextStore.size).toBe(sizeBefore);
  });

  test('empty pipeline rejects per-call auth requiring authentication, preserving scheme preference order', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const runtime = new PipelineBuilder(transport).build();
    const options = RequestOptions.newBuilder()
      .auth(
        createAuthDescriptor([
          createAuthRequirement('DIGEST'),
          createAuthRequirement('API_KEY'),
        ]),
      )
      .build();

    const thrown = await captureRejection(
      runtime.send(aRequest('https://api.example.com/secret'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    const error = thrown as AuthResolutionError;
    expect(error.requiredSchemes).toEqual(['DIGEST', 'API_KEY']);
    expect(error.availableSchemes).toEqual([]);
    expect(transport.calls.length).toBe(0);
  });
});

describe('Runtime.send auth-requirement guard: non-empty pipeline without AUTH (AUTH-6)', () => {
  test('non-empty pipeline without an AUTH step rejects before running any step or transport', async () => {
    const transport = new RecordingTransport(aResponse(200));
    let stepCalls = 0;
    const probe: StepDescriptor = {
      type: Symbol('pre-redirect-probe'),
      stage: 'PRE_REDIRECT',
      fn: (request, ctx) => {
        stepCalls += 1;
        return ctx.next(request);
      },
    };
    const postAuthProbe: StepDescriptor = {
      type: Symbol('post-auth-probe'),
      stage: 'POST_AUTH',
      fn: (request, ctx) => {
        stepCalls += 1;
        return ctx.next(request);
      },
    };
    const runtime = new PipelineBuilder(transport)
      .append(probe)
      .append(retryStep())
      .append(postAuthProbe)
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();
    const sizeBefore = contextStore.size;

    const thrown = await captureRejection(
      runtime.send(aRequest('https://api.example.com/secret'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    const error = thrown as AuthResolutionError;
    expect(error.requiredSchemes).toEqual(['OAUTH2']);
    expect(error.availableSchemes).toEqual([]);
    expect(stepCalls).toBe(0);
    expect(transport.calls.length).toBe(0);
    expect(contextStore.size).toBe(sizeBefore);
  });

  test('flattened pipeline with authStep removed rejects required auth', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const withAuth = new PipelineBuilder(transport)
      .append(passthroughStep())
      .append(apiKeyAuthStep())
      .build();
    const stripped = PipelineBuilder.seedFrom(withAuth, 'flatten')
      .remove(AUTH_STEP_TYPE)
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .build();

    const thrown = await captureRejection(
      stripped.send(aRequest('https://api.example.com/stripped'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    expect(transport.calls.length).toBe(0);
  });
});

describe('Runtime.send auth-requirement guard: anonymous and tier precedence (AUTH-4, AUTH-5)', () => {
  test('proceeds normally when no requirement is declared, NO_AUTH is set, or anonymous is an alternative', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const emptyRuntime = new PipelineBuilder(transport).build();
    const nonEmptyRuntime = new PipelineBuilder(transport)
      .append(passthroughStep())
      .build();
    const noAuth = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('NO_AUTH')]))
      .build();
    const optionalAuth = RequestOptions.newBuilder()
      .operationAuth(
        createAuthDescriptor([
          createAuthRequirement('OAUTH2'),
          createAuthRequirement('NO_AUTH'),
        ]),
      )
      .build();

    await emptyRuntime.send(aRequest('https://api.example.com/1'));
    await emptyRuntime.send(
      aRequest('https://api.example.com/2'),
      RequestOptions.EMPTY,
    );
    await emptyRuntime.send(aRequest('https://api.example.com/3'), noAuth);
    await emptyRuntime.send(
      aRequest('https://api.example.com/4'),
      optionalAuth,
    );
    await nonEmptyRuntime.send(aRequest('https://api.example.com/5'), noAuth);
    await nonEmptyRuntime.send(
      aRequest('https://api.example.com/6'),
      optionalAuth,
    );

    expect(transport.calls.length).toBe(6);
  });

  test('honors AUTH-4 tier precedence between per-call auth and operationAuth', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const runtime = new PipelineBuilder(transport).build();
    // perCall NO_AUTH beats operationAuth OAUTH2 -> allowed anonymously.
    const perCallOptOut = RequestOptions.newBuilder()
      .auth(createAuthDescriptor([createAuthRequirement('NO_AUTH')]))
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();
    // perCall API_KEY beats operationAuth NO_AUTH -> must reject with API_KEY.
    const perCallRequired = RequestOptions.newBuilder()
      .auth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .operationAuth(createAuthDescriptor([createAuthRequirement('NO_AUTH')]))
      .build();

    const ok = await runtime.send(
      aRequest('https://api.example.com/opt-out'),
      perCallOptOut,
    );
    expect(ok.status.code).toBe(200);
    expect(transport.calls.length).toBe(1);

    const thrown = await captureRejection(
      runtime.send(
        aRequest('https://api.example.com/required'),
        perCallRequired,
      ),
    );
    expect(thrown).toBeInstanceOf(AuthResolutionError);
    expect((thrown as AuthResolutionError).requiredSchemes).toEqual([
      'API_KEY',
    ]);
    expect(transport.calls.length).toBe(1);
  });
});

describe('Runtime.send auth-requirement guard: installed AUTH step and operation span (AUTH-6, OBS-29)', () => {
  test('delegates normally when authStep or a custom AUTH-stage step is installed', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const withBuiltInAuth = new PipelineBuilder(transport)
      .append(apiKeyAuthStep())
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .build();

    await withBuiltInAuth.send(aRequest('https://api.example.com/a'), options);
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'secret-key',
    );

    let customAuthCalls = 0;
    const customAuth: StepDescriptor = {
      type: Symbol('custom-auth'),
      stage: 'AUTH',
      fn: (request, ctx) => {
        customAuthCalls += 1;
        return ctx.next(request);
      },
    };
    const withCustomAuth = new PipelineBuilder(transport)
      .append(customAuth)
      .build();

    await withCustomAuth.send(aRequest('https://api.example.com/b'), options);
    expect(customAuthCalls).toBe(1);
    expect(transport.calls.length).toBe(2);
  });

  test('non-empty pipeline records AuthResolutionError on the operation span and ends it cleanly (OBS-29)', async () => {
    const {tracer, spans} = recordingTracer();
    const transport = new RecordingTransport(aResponse(200));
    let stepRan = false;
    const probe: StepDescriptor = {
      type: Symbol('never-reached'),
      stage: 'PRE_REDIRECT',
      fn: (request, ctx) => {
        stepRan = true;
        return ctx.next(request);
      },
    };
    const runtime = runtimeWith(tracer, transport, [probe]);
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();
    const sizeBefore = contextStore.size;

    const thrown = await captureRejection(
      runtime.send(aRequest('https://api.example.com/traced'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    expect(stepRan).toBe(false);
    expect(transport.calls.length).toBe(0);
    expect(spans.length).toBe(1);
    expect(spans[0]?.ended).toBe(1);
    expect(spans[0]?.exceptions).toEqual([thrown]);
    expect(getActiveSpan()).toBe(NOOP_SPAN);
    expect(contextStore.size).toBe(sizeBefore);
  });
});

describe('Runtime.send auth-requirement guard: nested outer without AUTH (PIPE-26, AUTH-6)', () => {
  test('outer pipeline without AUTH delegates cleanly when nested inner Runtime has an AUTH step', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const inner = new PipelineBuilder(transport)
      .append(apiKeyAuthStep())
      .build();
    const outerNonEmpty = PipelineBuilder.seedFrom(inner, 'nest')
      .append(passthroughStep())
      .build();
    const outerEmpty = PipelineBuilder.seedFrom(inner, 'nest').build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .build();

    await outerNonEmpty.send(aRequest('https://api.example.com/1'), options);
    await outerEmpty.send(aRequest('https://api.example.com/2'), options);

    expect(transport.calls.length).toBe(2);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'secret-key',
    );
    expect(transport.calls[1]?.request.headers.get('Authorization')).toBe(
      'secret-key',
    );
  });

  test('outer pipeline without AUTH nested over inner Runtime without AUTH fails before any step runs', async () => {
    const transport = new RecordingTransport(aResponse(200));
    let stepCalls = 0;
    const countStep = (label: string): StepDescriptor => ({
      type: Symbol(label),
      stage: 'PRE_LOGGING',
      fn: (request, ctx) => {
        stepCalls += 1;
        return ctx.next(request);
      },
    });
    const inner = new PipelineBuilder(transport)
      .append(countStep('inner'))
      .build();
    const outer = PipelineBuilder.seedFrom(inner, 'nest')
      .append(countStep('outer'))
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();

    const thrown = await captureRejection(
      outer.send(aRequest('https://api.example.com/nested-no-auth'), options),
    );

    expect(thrown).toBeInstanceOf(AuthResolutionError);
    expect(stepCalls).toBe(0);
    expect(transport.calls.length).toBe(0);
  });
});

describe('Runtime.send auth-requirement guard: nested outer WITH AUTH (PIPE-26, AUTH-6)', () => {
  test('outer pipeline WITH AUTH nested over inner Runtime without AUTH succeeds, while direct inner.send still rejects', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const inner = new PipelineBuilder(transport)
      .append(passthroughStep())
      .build();
    const middleEmpty = PipelineBuilder.seedFrom(inner, 'nest').build();
    const outer = PipelineBuilder.seedFrom(middleEmpty, 'nest')
      .append(apiKeyAuthStep())
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .build();

    const response = await outer.send(
      aRequest('https://api.example.com/outer-auth'),
      options,
    );
    expect(response.status.code).toBe(200);
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'secret-key',
    );
    expect(transport.calls[0]?.options).toBe(options);

    // Calling the inner runtime directly without the outer AUTH step MUST still reject.
    const directFailure = await captureRejection(
      inner.send(aRequest('https://api.example.com/direct-inner'), options),
    );
    expect(directFailure).toBeInstanceOf(AuthResolutionError);
    expect(transport.calls.length).toBe(1);
  });

  test('outer WITH AUTH forwards auth-handled state through a non-empty middle Runtime without AUTH', async () => {
    const transport = new RecordingTransport(aResponse(200));
    const order: string[] = [];
    const tagStep = (label: string): StepDescriptor => ({
      type: Symbol(label),
      stage: 'PRE_LOGGING',
      fn: (request, ctx) => {
        order.push(label);
        return ctx.next(request);
      },
    });
    const inner = new PipelineBuilder(transport)
      .append(tagStep('inner'))
      .build();
    const middle = PipelineBuilder.seedFrom(inner, 'nest')
      .append(tagStep('middle'))
      .build();
    const outer = PipelineBuilder.seedFrom(middle, 'nest')
      .append(apiKeyAuthStep())
      .build();
    const options = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('API_KEY')]))
      .build();

    const response = await outer.send(
      aRequest('https://api.example.com/three-layer'),
      options,
    );
    expect(response.status.code).toBe(200);
    expect(order).toEqual(['middle', 'inner']);
    expect(transport.calls[0]?.request.headers.get('Authorization')).toBe(
      'secret-key',
    );
  });
});

describe('Runtime.send auth-requirement guard: side-client isolation (AUTH-6)', () => {
  test('an independent no-auth Runtime invoked inside an AUTH step still rejects required auth', async () => {
    const outerTransport = new RecordingTransport(aResponse(200));
    const sideTransport = new RecordingTransport(aResponse(200));
    const sideRuntime = new PipelineBuilder(sideTransport).build();
    const sideOptions = RequestOptions.newBuilder()
      .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
      .build();
    let sideError: unknown;
    const customAuth: StepDescriptor = {
      type: Symbol('auth-calling-side-client'),
      stage: 'AUTH',
      fn: async (request, ctx) => {
        sideError = await captureRejection(
          sideRuntime.send(
            aRequest('https://idp.example.com/token'),
            sideOptions,
          ),
        );
        return ctx.next(request);
      },
    };
    const outer = new PipelineBuilder(outerTransport)
      .append(customAuth)
      .build();

    await outer.send(
      aRequest('https://api.example.com/resource'),
      RequestOptions.newBuilder()
        .operationAuth(createAuthDescriptor([createAuthRequirement('OAUTH2')]))
        .build(),
    );

    expect(sideError).toBeInstanceOf(AuthResolutionError);
    expect(sideTransport.calls.length).toBe(0);
    expect(outerTransport.calls.length).toBe(1);
  });
});
