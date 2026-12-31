// SPDX-License-Identifier: MIT
// tests/node-conformance/dual-copy-core.test.mjs
//
// Exercises: RETRY-2 (retryable failure classification), TRANSPORT-20 (TransportFailureError extends
// IoError), PIPE-6/PIPE-18/PIPE-21 (step-type symbol identity across builder edits).
//
// Loads two genuinely distinct copies of the built `@dexpace/core` package by copying `dist/` into
// a temporary directory with `"type": "module"` and importing both entry points. Using a `?copy=2`
// query string on `dist/index.js` is NOT sufficient because the barrel's relative re-exports still
// resolve to the same cached submodule URLs; asserting constructor inequality (`coreA.DexpaceError
// !== coreB.DexpaceError`) proves two separate module graphs are loaded.
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, it} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DIST_DIR = fileURLToPath(
  new URL('../../packages/core/dist', import.meta.url),
);

function responseOf(core, request, code) {
  return core.Response.newBuilder()
    .status(core.Status.of(code))
    .protocol(core.Protocol.HTTP_1_1)
    .headers(core.Headers.newBuilder().build())
    .request(request)
    .build();
}

function makeAllExportedErrors(core) {
  return [
    ['DexpaceError', new core.DexpaceError('root')],
    ['RequiredFieldError', new core.RequiredFieldError('url')],
    [
      'HeaderValidationError',
      new core.HeaderValidationError('name', 'X-Bad', undefined),
    ],
    ['MediaTypeParseError', new core.MediaTypeParseError('bad')],
    ['ProtocolParseError', new core.ProtocolParseError('bad')],
    ['UrlConstructionError', new core.UrlConstructionError('bad')],
    [
      'RequestOptionsValidationError',
      new core.RequestOptionsValidationError('bad'),
    ],
    ['EtagParseError', new core.EtagParseError('bad')],
    ['HttpRangeValidationError', new core.HttpRangeValidationError('bad')],
    [
      'RequestConditionsValidationError',
      new core.RequestConditionsValidationError('bad'),
    ],
    ['RequestBodyNotAllowedError', new core.RequestBodyNotAllowedError('GET')],
    ['IoError', new core.IoError('io')],
    ['EndOfStreamError', new core.EndOfStreamError(1, 2)],
    [
      'SourceContractViolationError',
      new core.SourceContractViolationError('bad source'),
    ],
    ['ClosedResourceError', new core.ClosedResourceError('source')],
    ['AllocationLimitError', new core.AllocationLimitError(10, 5)],
    ['TransportFailureError', new core.TransportFailureError('reset')],
    ['CancellationError', new core.CancellationError('aborted')],
    [
      'OperationAssemblyError',
      new core.OperationAssemblyError('missing', 'id'),
    ],
    ['ConsumedBodyError', new core.ConsumedBodyError('stream')],
    ['MultipartBoundaryError', new core.MultipartBoundaryError('bad')],
    ['FormBodyValidationError', new core.FormBodyValidationError('f', {})],
    ['HttpStatusValidationError', new core.HttpStatusValidationError(200)],
    ['HttpStatusError', new core.HttpStatusError(503, undefined, undefined)],
    [
      'PillarCollisionError',
      new core.PillarCollisionError('AUTH', Symbol('a'), Symbol('b')),
    ],
    ['AnchorNotFoundError', new core.AnchorNotFoundError(Symbol('a'), 'op')],
    [
      'CrossStageEditError',
      new core.CrossStageEditError('PRE_AUTH', 'POST_AUTH'),
    ],
    [
      'CursorAlreadyAdvancedError',
      new core.CursorAlreadyAdvancedError('PRE_AUTH'),
    ],
    ['ReservedStageError', new core.ReservedStageError('append')],
    ['RetryDiscardedResponseError', new core.RetryDiscardedResponseError(200)],
    [
      'NonReplayableBodyError',
      new core.NonReplayableBodyError('https://example.test/next'),
    ],
    [
      'SchemeDowngradeError',
      new core.SchemeDowngradeError(
        'https://example.test/a',
        'http://example.test/b',
      ),
    ],
    ['AuthResolutionError', new core.AuthResolutionError('no auth')],
    [
      'PlaintextCredentialError',
      new core.PlaintextCredentialError('authStep', 'OAUTH2'),
    ],
    ['SerializationError', new core.SerializationError('encode failed')],
    ['DeserializationError', new core.DeserializationError('decode failed')],
    ['SseStreamError', new core.SseStreamError('sse')],
    ['SseLineTooLongError', new core.SseLineTooLongError(1024)],
    ['PaginationError', new core.PaginationError('page')],
  ];
}

describe('dual-copy @dexpace/core resilience and identity', () => {
  let tmpDir;
  let coreA;
  let coreB;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dexpace-dual-core-'));
    // Minimal package boundary so Node 20 resolves `.js` files inside the temp copy as ESM.
    writeFileSync(join(tmpDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    cpSync(DIST_DIR, join(tmpDir, 'dist'), {recursive: true});

    coreA = await import(pathToFileURL(join(DIST_DIR, 'index.js')).href);
    coreB = await import(pathToFileURL(join(tmpDir, 'dist', 'index.js')).href);

    // Guard against accidental module-cache sharing: both copies must hold distinct constructors.
    assert.notEqual(coreA.DexpaceError, coreB.DexpaceError);
    assert.notEqual(coreA.IoError, coreB.IoError);
    assert.notEqual(coreA.TransportFailureError, coreB.TransportFailureError);
    assert.notEqual(coreA.HttpStatusError, coreB.HttpStatusError);
  });

  after(() => {
    if (tmpDir !== undefined) {
      rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it('retries TransportFailureError thrown by a second copy of core (RETRY-2)', async () => {
    let sends = 0;
    const transport = {
      async send(request) {
        sends += 1;
        if (sends <= 2) {
          throw new coreB.TransportFailureError('connection reset');
        }
        return responseOf(coreA, request, 200);
      },
      async close() {},
    };

    const runtime = new coreA.PipelineBuilder(transport)
      .append(
        coreA.retryStep({
          settings: {maxAttempts: 3, fixedDelayMs: 0},
        }),
      )
      .build();
    const request = coreA.Request.newBuilder()
      .method('GET')
      .url('https://example.test/resource')
      .build();

    const response = await runtime.send(request);
    assert.equal(response.status.code, 200);
    assert.equal(sends, 3);
  });

  it('retries HttpStatusError and TransportFailureError in cause chains across copies, without retrying EndOfStreamError', async () => {
    let statusSends = 0;
    const statusTransport = {
      async send(request) {
        statusSends += 1;
        if (statusSends === 1) {
          throw new coreB.HttpStatusError(503, undefined, undefined);
        }
        return responseOf(coreA, request, 200);
      },
      async close() {},
    };
    const statusRuntime = new coreA.PipelineBuilder(statusTransport)
      .append(coreA.retryStep({settings: {maxAttempts: 2, fixedDelayMs: 0}}))
      .build();
    const req = coreA.Request.newBuilder()
      .method('GET')
      .url('https://example.test/status')
      .build();
    const statusRes = await statusRuntime.send(req);
    assert.equal(statusRes.status.code, 200);
    assert.equal(statusSends, 2);

    // Wrapped TransportFailureError in cause chain
    let causeSends = 0;
    const causeTransport = {
      async send(request) {
        causeSends += 1;
        if (causeSends === 1) {
          throw new Error('wrapper', {
            cause: new coreB.TransportFailureError('peer reset'),
          });
        }
        return responseOf(coreA, request, 200);
      },
      async close() {},
    };
    const causeRuntime = new coreA.PipelineBuilder(causeTransport)
      .append(coreA.retryStep({settings: {maxAttempts: 2, fixedDelayMs: 0}}))
      .build();
    const causeRes = await causeRuntime.send(req);
    assert.equal(causeRes.status.code, 200);
    assert.equal(causeSends, 2);

    // EndOfStreamError is NOT an IoError subtype (deviations item 17) and must not be retried.
    let eosSends = 0;
    const eosTransport = {
      async send() {
        eosSends += 1;
        throw new coreB.EndOfStreamError(1, 4);
      },
      async close() {},
    };
    const eosRuntime = new coreA.PipelineBuilder(eosTransport)
      .append(coreA.retryStep({settings: {maxAttempts: 3, fixedDelayMs: 0}}))
      .build();
    await assert.rejects(
      () => eosRuntime.send(req),
      err => {
        assert.equal(err instanceof coreA.EndOfStreamError, true);
        assert.equal(err instanceof coreA.IoError, false);
        assert.equal(coreA.isIoError(err), true);
        return true;
      },
    );
    assert.equal(eosSends, 1);
  });

  it('matches every exported error class and family guard across copies without subclass false positives', () => {
    const errorsFromB = makeAllExportedErrors(coreB);
    assert.equal(errorsFromB.length, 39);

    for (const [name, err] of errorsFromB) {
      const ClsA = coreA[name];
      assert.equal(typeof ClsA, 'function', `expected ${name} export on coreA`);
      assert.equal(
        err instanceof ClsA,
        true,
        `expected coreB.${name} instanceof coreA.${name}`,
      );
      assert.equal(
        err instanceof coreA.DexpaceError,
        true,
        `expected coreB.${name} instanceof coreA.DexpaceError`,
      );
    }

    // Inheritance chain for the one 3-level class: TransportFailureError -> IoError -> DexpaceError
    const tfeB = new coreB.TransportFailureError('reset');
    assert.equal(tfeB instanceof coreA.TransportFailureError, true);
    assert.equal(tfeB instanceof coreA.IoError, true);
    assert.equal(tfeB instanceof coreA.DexpaceError, true);
    assert.equal(coreA.isIoError(tfeB), true);

    // Superclass must NOT falsely match subclass
    const ioB = new coreB.IoError('io');
    assert.equal(ioB instanceof coreA.IoError, true);
    assert.equal(ioB instanceof coreA.DexpaceError, true);
    assert.equal(ioB instanceof coreA.TransportFailureError, false);
    assert.equal(coreA.isIoError(ioB), true);

    // 2-level boundary preserved across copies
    const eosB = new coreB.EndOfStreamError(1, 2);
    assert.equal(eosB instanceof coreA.EndOfStreamError, true);
    assert.equal(eosB instanceof coreA.IoError, false);
    assert.equal(eosB instanceof coreA.TransportFailureError, false);
    assert.equal(coreA.isIoError(eosB), true);

    // Cross-copy family guards
    assert.equal(
      coreA.isDomainModelError(new coreB.RequiredFieldError('x')),
      true,
    );
    assert.equal(
      coreA.isDomainModelError(new coreB.RequestBodyNotAllowedError('GET')),
      true,
    );
    assert.equal(coreA.isDomainModelError(new coreB.IoError('x')), false);

    assert.equal(
      coreA.isBodyError(new coreB.ConsumedBodyError('stream')),
      true,
    );
    assert.equal(
      coreA.isBodyError(new coreB.MultipartBoundaryError('b')),
      true,
    );
    assert.equal(
      coreA.isBodyError(new coreB.FormBodyValidationError('f', {})),
      true,
    );
    assert.equal(
      coreA.isBodyError(new coreB.HttpStatusValidationError(200)),
      false,
    );

    assert.equal(coreA.isSerdeError(new coreB.SerializationError('s')), true);
    assert.equal(coreA.isSerdeError(new coreB.DeserializationError('d')), true);
    assert.equal(coreA.isSerdeError(new coreB.IoError('x')), false);

    // Unrelated siblings must not match each other
    assert.equal(
      new coreB.CancellationError('c') instanceof coreA.IoError,
      false,
    );
    assert.equal(
      new coreB.HttpStatusError(500, undefined, undefined) instanceof
        coreA.IoError,
      false,
    );

    // Primitives, null/undefined, plain objects, and plain Errors return false
    for (const nonSdk of [
      null,
      undefined,
      0,
      'err',
      true,
      Symbol('x'),
      {},
      Object.create(null),
      new Error('plain'),
    ]) {
      assert.equal(nonSdk instanceof coreA.DexpaceError, false);
      assert.equal(nonSdk instanceof coreA.IoError, false);
      assert.equal(nonSdk instanceof coreA.TransportFailureError, false);
    }
  });

  it('preserves instanceof semantics for user subclasses of core error classes', () => {
    class MyCustomIoError extends coreA.IoError {}
    class MySubIoError extends MyCustomIoError {}

    const custom = new MyCustomIoError('custom');
    const sub = new MySubIoError('sub');
    const baseA = new coreA.IoError('baseA');
    const baseB = new coreB.IoError('baseB');
    const tfeB = new coreB.TransportFailureError('tfeB');

    assert.equal(custom instanceof MyCustomIoError, true);
    assert.equal(custom instanceof MySubIoError, false);
    assert.equal(custom instanceof coreA.IoError, true);
    assert.equal(custom instanceof coreB.IoError, true);
    assert.equal(custom instanceof coreB.DexpaceError, true);
    assert.equal(custom instanceof coreB.TransportFailureError, false);

    assert.equal(sub instanceof MySubIoError, true);
    assert.equal(sub instanceof MyCustomIoError, true);
    assert.equal(sub instanceof coreB.IoError, true);
    assert.equal(sub instanceof coreB.DexpaceError, true);

    assert.equal(baseA instanceof MyCustomIoError, false);
    assert.equal(baseB instanceof MyCustomIoError, false);
    assert.equal(tfeB instanceof MyCustomIoError, false);
  });

  it('shares well-known step-type symbols across copies in PipelineBuilder (PIPE-6/PIPE-18)', () => {
    const authSettings = {credentials: {}, tiers: {}};
    const noopTransport = {
      send() {
        return Promise.reject(new Error('unused'));
      },
      async close() {},
    };

    assert.equal(
      coreA.authStep(authSettings).type,
      coreB.authStep(authSettings).type,
    );
    assert.equal(coreA.retryStep().type, coreB.retryStep().type);
    assert.equal(coreA.redirectStep().type, coreB.redirectStep().type);
    assert.equal(
      coreA.stripCrossOriginMarkerStep().type,
      coreB.stripCrossOriginMarkerStep().type,
    );
    assert.equal(coreA.LOGGING_STEP_TYPE, coreB.LOGGING_STEP_TYPE);
    assert.equal(
      coreA.clientIdentityStep().type,
      coreB.clientIdentityStep().type,
    );

    // Seed with copy B's authStep, remove using copy A's authStep.type
    const removeBuilder = new coreA.PipelineBuilder(noopTransport).append(
      coreB.authStep(authSettings),
    );
    removeBuilder.remove(coreA.authStep(authSettings).type);
    assert.equal(removeBuilder.build().steps.length, 0);

    // Seed with copy B's authStep, replace using copy A's authStep.type
    const replacement = coreA.authStep(authSettings);
    const replaceBuilder = new coreA.PipelineBuilder(noopTransport).append(
      coreB.authStep(authSettings),
    );
    replaceBuilder.replace(replacement.type, replacement);
    const replacedSteps = replaceBuilder.build().steps;
    assert.equal(replacedSteps.length, 1);
    assert.equal(replacedSteps[0], replacement);

    // Idempotent pillar dedupe across copies (PIPE-6)
    const dedupeBuilder = new coreA.PipelineBuilder(noopTransport)
      .append(coreB.authStep(authSettings))
      .append(coreA.authStep(authSettings));
    assert.equal(dedupeBuilder.build().steps.length, 1);

    // Seed with copy B's loggingStep, remove using copy A's LOGGING_STEP_TYPE
    const logBuilder = new coreA.PipelineBuilder(noopTransport).append(
      coreB.loggingStep(),
    );
    logBuilder.remove(coreA.LOGGING_STEP_TYPE);
    assert.equal(logBuilder.build().steps.length, 0);

    // withRedirect idempotency across copies (strip-marker + redirect)
    const redirBuilder = new coreA.PipelineBuilder(noopTransport);
    coreB.withRedirect(redirBuilder);
    coreA.withRedirect(redirBuilder);
    assert.equal(redirBuilder.build().steps.length, 2);
  });
});
