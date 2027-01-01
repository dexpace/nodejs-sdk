// SPDX-License-Identifier: MIT
// packages/transport-shared/src/index.ts
export {abortToSdkError} from './abort-mapping.js';
export {hasNoResponseBody} from './body-less.js';
export {
  isMaterializable,
  materializeBody,
  producerFailure,
  pumpBody,
  type BodyPump,
} from './body-pump.js';
export {requireValidDefaultTimeoutMs} from './default-timeout.js';
export {
  isPermanentDispatchFailure,
  toDispatchFailure,
} from './dispatch-classification.js';
export {createDropLogger, type HeaderDropLogging} from './drop-log.js';
export {
  degradeInboundHeaders,
  mapOutboundHeaders,
  type MapOutboundHeadersOptions,
} from './header-mapping.js';
export {
  DEFAULT_DRAIN_MAX_BYTES,
  DEFAULT_DRAIN_MAX_MS,
  drainBounded,
  fromReadableStream,
  parseKnownContentLength,
  toDrainableStream,
  type BoundedDrainOptions,
  type ChunkReadResult,
  type DrainOutcome,
  type DrainableChunkSource,
} from './response-drain.js';
export {forkSignal, type ForkedSignal} from './signal-fork.js';
