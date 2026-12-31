// SPDX-License-Identifier: MIT
// packages/core/src/pipeline/builder.ts
import type {InstrumentationBundle} from '../context/instrumentation.js';
import {invariant} from '../invariant.js';
import type {Transport} from '../seams/transport.js';
import {
  AnchorNotFoundError,
  CrossStageEditError,
  PillarCollisionError,
  ReservedStageError,
} from './errors.js';
import {createRuntime, pipelineOptionsOf, type Runtime} from './runtime.js';
import {PILLAR_STAGES, STAGE_ORDER, type Stage} from './stage.js';
import type {StepDescriptor} from './step.js';

interface AnchorLocation {
  readonly stage: Stage;
  readonly index: number;
}

const VALID_STAGES: ReadonlySet<string> = new Set<string>(STAGE_ORDER);

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'Array';
  return typeof value;
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`;
  return describeType(value);
}

/**
 * What a pipeline carries into every call it drives, as opposed to what a single call carries
 * (`RequestOptions`) or what one step is configured with (a pillar's own settings).
 *
 * Both fields are per-pipeline by construction: `CTX-4` gives every `send()` its own context key, and
 * the bundle is shared by reference across that call's three promotions (`CTX-2`/`CTX-3`), so a client
 * that needs two operation names builds two pipelines — cheap, since `seedFrom(runtime, 'flatten')`
 * derives the second from the first and carries these options with it.
 *
 * @public
 */
export interface PipelineOptions {
  /**
   * The correlation bundle every context of every call carries (`CTX-14`), and — through its
   * `tracerFactory` — the source of the one `http.client.operation` span `Runtime.send()` opens per
   * logical operation (`OBS-29`). Build one with `createInstrumentationBundle(tracerFactory)`.
   *
   * @defaultValue the disabled-tracing no-op bundle (`CTX-15`), which opens no span at all
   */
  readonly instrumentation?: InstrumentationBundle | undefined;
  /**
   * The advisory operation label (`CTX-16`) — a schema-defined operation id such as `'GetUser'`.
   * Carried unchanged from the request context through every promotion, exposed to the tracing seam
   * (the LOGGING pillar step names its per-attempt span with it), and never an input to the request,
   * the dispatch decision or the store key.
   *
   * @defaultValue `undefined` — a raw request that belongs to no named operation
   */
  readonly operationName?: string | undefined;
}

/**
 * Assembles a stage-based pipeline via surgical edits (PIPE-7, PIPE-18..PIPE-24), flattening into an
 * immutable Runtime at build() time (PIPE-25). Mutable while being built; the produced Runtime is frozen.
 *
 * @public
 */
export class PipelineBuilder {
  readonly #buckets = new Map<Stage, StepDescriptor[]>();
  readonly #transport: Transport;
  readonly #options: PipelineOptions;

  /**
   * @param transport - the terminal transport the built pipeline dispatches to. Never closed by the
   *   pipeline (PIPE-27).
   * @param options - what the built pipeline carries into every call: the instrumentation bundle and
   *   the advisory operation name. Optional, and optional in the second position deliberately — this
   *   is the only public way to reach `OBS-29`'s per-operation span and `CTX-16`'s operation name,
   *   and adding it must not break the one-argument construction every existing caller writes.
   */
  constructor(transport: Transport, options: PipelineOptions = {}) {
    this.#transport = transport;
    this.#options = options;
  }

  /**
   * Seats `descriptor` at the tail of its own stage bucket (PIPE-7).
   *
   * @throws ReservedStageError when the descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws PillarCollisionError when its pillar stage already holds a different step descriptor
   *   (PIPE-5); re-seating the exact same descriptor object reference is an idempotent no-op instead
   *   (PIPE-6).
   * @throws an assertion failure (a caller bug, not a catchable condition) when `descriptor` is not a
   *   valid {@link StepDescriptor} (non-null object with symbol `type`, recognized `stage`, and callable
   *   `fn`).
   */
  append(descriptor: StepDescriptor): this {
    this.#validateDescriptor(descriptor, 'append');
    this.#rejectReservedStage(descriptor.stage, 'append');
    if (this.#pillarSlot(descriptor) === 'occupied-same-descriptor')
      return this;
    this.#insertAt(descriptor.stage, descriptor, 'tail');
    return this;
  }

  /**
   * Seats `descriptor` at the head of its own stage bucket (PIPE-7).
   *
   * @throws ReservedStageError when the descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws PillarCollisionError when its pillar stage already holds a different step descriptor
   *   (PIPE-5); re-seating the exact same descriptor object reference is an idempotent no-op instead
   *   (PIPE-6).
   * @throws an assertion failure (a caller bug, not a catchable condition) when `descriptor` is not a
   *   valid {@link StepDescriptor}.
   */
  prepend(descriptor: StepDescriptor): this {
    this.#validateDescriptor(descriptor, 'prepend');
    this.#rejectReservedStage(descriptor.stage, 'prepend');
    if (this.#pillarSlot(descriptor) === 'occupied-same-descriptor')
      return this;
    this.#insertAt(descriptor.stage, descriptor, 'head');
    return this;
  }

  /**
   * PIPE-38: batch iteration order preserved within a stage.
   *
   * @throws ReservedStageError as {@link PipelineBuilder.append}, on the first offending descriptor.
   * @throws PillarCollisionError as {@link PipelineBuilder.append}. Not all-or-nothing: descriptors
   *   before the offending one are already seated — `reload` is the transactional bulk path (PIPE-23).
   * @throws an assertion failure (a caller bug, not a catchable condition) as
   *   {@link PipelineBuilder.append}.
   */
  appendAll(descriptors: readonly StepDescriptor[]): this {
    for (const descriptor of descriptors) this.append(descriptor);
    return this;
  }

  /**
   * PIPE-38: each element prepended individually -- the batch order comes out reversed, by
   * construction. This asymmetry with {@link PipelineBuilder.appendAll} is the documented one PIPE-38
   * requires a port to state.
   *
   * @throws ReservedStageError as {@link PipelineBuilder.prepend}, on the first offending descriptor.
   * @throws PillarCollisionError as {@link PipelineBuilder.prepend}. Not all-or-nothing, as above.
   * @throws an assertion failure (a caller bug, not a catchable condition) as
   *   {@link PipelineBuilder.prepend}.
   */
  prependAll(descriptors: readonly StepDescriptor[]): this {
    for (const descriptor of descriptors) this.prepend(descriptor);
    return this;
  }

  /**
   * Seats `descriptor` immediately after the first existing instance of `anchorType` (PIPE-18).
   *
   * @throws ReservedStageError when the descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws AnchorNotFoundError when no step of `anchorType` is present (PIPE-21).
   * @throws CrossStageEditError when the descriptor's stage differs from the anchor's (PIPE-18).
   * @throws PillarCollisionError when the anchor's pillar stage already holds a different step
   *   descriptor (PIPE-5).
   * @throws an assertion failure (a caller bug, not a catchable condition) when `descriptor` is not a
   *   valid {@link StepDescriptor}.
   */
  insertAfter(anchorType: symbol, descriptor: StepDescriptor): this {
    this.#validateDescriptor(descriptor, 'insertAfter');
    this.#rejectReservedStage(descriptor.stage, 'insertAfter');
    const anchor = this.#requireAnchor(anchorType, 'insertAfter');
    this.#requireSameStage(anchor.stage, descriptor.stage);
    if (this.#pillarSlot(descriptor) === 'occupied-same-descriptor')
      return this;
    const bucket = this.#requireAnchorBucket(anchor);
    bucket.splice(anchor.index + 1, 0, descriptor);
    return this;
  }

  /**
   * Seats `descriptor` immediately before the first existing instance of `anchorType` (PIPE-18).
   *
   * @throws ReservedStageError when the descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws AnchorNotFoundError when no step of `anchorType` is present (PIPE-21).
   * @throws CrossStageEditError when the descriptor's stage differs from the anchor's (PIPE-18).
   * @throws PillarCollisionError when the anchor's pillar stage already holds a different step
   *   descriptor (PIPE-5).
   * @throws an assertion failure (a caller bug, not a catchable condition) when `descriptor` is not a
   *   valid {@link StepDescriptor}.
   */
  insertBefore(anchorType: symbol, descriptor: StepDescriptor): this {
    this.#validateDescriptor(descriptor, 'insertBefore');
    this.#rejectReservedStage(descriptor.stage, 'insertBefore');
    const anchor = this.#requireAnchor(anchorType, 'insertBefore');
    this.#requireSameStage(anchor.stage, descriptor.stage);
    if (this.#pillarSlot(descriptor) === 'occupied-same-descriptor')
      return this;
    const bucket = this.#requireAnchorBucket(anchor);
    bucket.splice(anchor.index, 0, descriptor);
    return this;
  }

  /**
   * Swaps the first existing instance of `anchorType` for `descriptor`, in place (PIPE-19). The
   * sanctioned way past a pillar collision: PIPE-5 exempts `replace` from the pillar check, since it
   * swaps one occupant 1:1 within its own stage (including replacing a shipped pillar step with a
   * newly configured instance sharing the same `type` symbol).
   *
   * @throws ReservedStageError when the descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws AnchorNotFoundError when no step of `anchorType` is present (PIPE-21).
   * @throws CrossStageEditError when the descriptor's stage differs from the anchor's (PIPE-19).
   * @throws an assertion failure (a caller bug, not a catchable condition) when `descriptor` is not a
   *   valid {@link StepDescriptor}.
   */
  replace(anchorType: symbol, descriptor: StepDescriptor): this {
    this.#validateDescriptor(descriptor, 'replace');
    this.#rejectReservedStage(descriptor.stage, 'replace');
    const anchor = this.#requireAnchor(anchorType, 'replace');
    this.#requireSameStage(anchor.stage, descriptor.stage);
    const bucket = this.#requireAnchorBucket(anchor);
    bucket.splice(anchor.index, 1, descriptor);
    return this;
  }

  /**
   * PIPE-20: deletes every instance of `type`, preserving relative order; a no-op when absent. A stage
   * left with no steps keeps an empty bucket, which flattening and the pillar check both read as absent.
   */
  remove(type: symbol): this {
    for (const [stage, bucket] of this.#buckets) {
      const filtered = bucket.filter(entry => entry.type !== type);
      if (filtered.length !== bucket.length) this.#buckets.set(stage, filtered);
    }
    return this;
  }

  /**
   * PIPE-23: all-or-nothing -- validated fully before any existing content is touched, so a rejected
   * batch leaves the builder exactly as it was.
   *
   * @throws ReservedStageError when any descriptor declares the terminal `SEND` stage (PIPE-8).
   * @throws PillarCollisionError when two distinct descriptors claim one pillar stage (PIPE-5), even if
   *   they share the same `type` symbol; a repeat of the exact same descriptor object reference on one
   *   pillar is dropped instead, so the bulk path cannot seat two steps where `append` would seat one
   *   (PIPE-4/PIPE-6).
   * @throws an assertion failure (a caller bug, not a catchable condition) when any element is not a
   *   valid {@link StepDescriptor}.
   */
  reload(descriptors: readonly StepDescriptor[]): this {
    const admitted: StepDescriptor[] = [];
    const pillarOccupants = new Map<Stage, StepDescriptor>();
    for (const descriptor of descriptors) {
      this.#validateDescriptor(descriptor, 'reload');
      this.#rejectReservedStage(descriptor.stage, 'reload');
      if (!PILLAR_STAGES.has(descriptor.stage)) {
        admitted.push(descriptor);
        continue;
      }
      const occupant = pillarOccupants.get(descriptor.stage);
      // PIPE-6: re-installing the exact same descriptor object reference is idempotent, not a second step.
      if (occupant === descriptor) continue;
      if (occupant !== undefined) {
        throw new PillarCollisionError(
          descriptor.stage,
          occupant.type,
          descriptor.type,
        ); // PIPE-5
      }
      pillarOccupants.set(descriptor.stage, descriptor);
      admitted.push(descriptor);
    }
    // PIPE-4: `admitted` holds at most one entry per pillar stage by construction -- a same-reference
    // repeat was skipped above rather than pushed, so a batch cannot install two steps onto one pillar
    // the way the incremental `append` path already refuses to.
    this.#buckets.clear();
    for (const descriptor of admitted) {
      const bucket = this.#buckets.get(descriptor.stage);
      if (bucket === undefined)
        this.#buckets.set(descriptor.stage, [descriptor]);
      else bucket.push(descriptor);
    }
    return this;
  }

  /**
   * PIPE-35: derives a builder from an already-built `runtime`, under an explicit, non-defaulted
   * `mode` — the requirement's own MUST is that the flatten-vs-nest choice be explicit, never
   * accidental, so there is deliberately no default value.
   *
   * `flatten` re-buckets every seeded descriptor by its own stage and reuses `runtime`'s transport as
   * the new builder's terminal, so seeded and newly-appended steps run in the SAME cursor pass.
   * Pillar-collision rules apply exactly as they would to any other `append` sequence, because
   * flatten IS an append sequence.
   *
   * Seeding re-seats the SAME descriptor objects, never copies: a `StepDescriptor` is a plain record
   * around a closure, so any state that closure captured is now shared between `runtime` and the
   * builder derived from it. `authStep`'s `BearerTokenCache` is the live example — a flattened
   * builder shares one token cache, and therefore one single-flight slot, with the runtime it was
   * seeded from. That is usually what a caller wants (AUTH-34's coalescing only works when concurrent
   * calls meet at one instance), but it is sharing, not isolation; a caller who needs an independent
   * cache constructs a fresh `authStep`.
   *
   * `nest` constructs a fresh builder whose transport IS `runtime`, treated as an opaque `Transport`
   * — `Runtime implements Transport` (PIPE-26) makes this work with zero adapter code — so the new
   * builder's own steps run once, outside `runtime`'s already-flattened loops.
   *
   * @param runtime - the built pipeline to seed from.
   * @param mode - `'flatten'` to merge its steps into this builder's stages, `'nest'` to wrap it as
   *   this builder's transport.
   * @returns a fresh builder seeded per `mode`.
   * @throws PillarCollisionError in `'flatten'` mode when two distinct seeded descriptors claim one
   *   pillar stage (PIPE-5) — the same rule `append` enforces.
   * @throws an assertion failure (a caller bug, not a catchable condition) when `mode` is neither
   *   `'flatten'` nor `'nest'` (PIPE-35).
   */
  static seedFrom(runtime: Runtime, mode: 'flatten' | 'nest'): PipelineBuilder {
    const modeValue: unknown = mode;
    invariant(
      modeValue === 'flatten' || modeValue === 'nest',
      `seedFrom: mode must be 'flatten' or 'nest', got ${describeValue(modeValue)}`,
    );
    if (mode === 'flatten') {
      // Flatten produces the pipeline that REPLACES `runtime`, so it inherits `runtime`'s
      // `PipelineOptions` along with its steps: dropping them would silently un-trace a client that
      // seeded from a traced preset, and there is no other way for the derived builder to recover
      // them. `nest` needs no such carry -- `runtime` is still there, as the terminal transport,
      // driving its own contexts with its own bundle.
      return new PipelineBuilder(
        runtime.transport,
        pipelineOptionsOf(runtime),
      ).appendAll(runtime.steps);
    }
    return new PipelineBuilder(runtime);
  }

  /** PIPE-25: flattens stage buckets in declaration order, skipping SEND, into an immutable Runtime. */
  build(): Runtime {
    const flattened: StepDescriptor[] = [];
    for (const stage of STAGE_ORDER) {
      if (stage === 'SEND') continue; // PIPE-8: terminal, reserved, flattening skips it.
      const bucket = this.#buckets.get(stage);
      if (bucket !== undefined) flattened.push(...bucket);
    }
    // Runtime copies and freezes -- PIPE-10/PIPE-25. `PipelineOptions` is structurally the public
    // half of `ContextInit`; the `key` half stays in-package, because CTX-4 wants one key per call.
    return createRuntime(flattened, this.#transport, this.#options);
  }

  #validateDescriptor(descriptor: StepDescriptor, operation: string): void {
    // Typed as `unknown` first: runtime validation exists for JS callers and casts the compiler
    // never sees, so the checks must survive a static type that says they cannot fail.
    const candidate: unknown = descriptor;
    invariant(
      typeof candidate === 'object' &&
        candidate !== null &&
        !Array.isArray(candidate),
      `${operation}: expected a StepDescriptor object with {type, stage, fn}, got ${describeType(candidate)}`,
    );
    const {type, stage, fn} = candidate as {
      readonly type?: unknown;
      readonly stage?: unknown;
      readonly fn?: unknown;
    };
    invariant(
      typeof type === 'symbol',
      `${operation}: StepDescriptor.type must be a symbol, got ${describeType(type)}`,
    );
    invariant(
      typeof stage === 'string' && VALID_STAGES.has(stage),
      `${operation}: StepDescriptor.stage must be a recognized Stage, got ${describeValue(stage)}`,
    );
    invariant(
      typeof fn === 'function',
      `${operation}: StepDescriptor.fn must be a function, got ${describeType(fn)}`,
    );
  }

  #rejectReservedStage(stage: Stage, operation: string): void {
    if (stage === 'SEND') throw new ReservedStageError(operation); // PIPE-8
  }

  /**
   * PIPE-4/5/6: `'ok'` when `descriptor` may be seated, `'occupied-same-descriptor'` when its pillar
   * already holds that exact descriptor object reference and the edit is an idempotent no-op. A bucket
   * emptied by `remove` counts as unoccupied.
   *
   * @throws PillarCollisionError when the pillar holds a different descriptor object (PIPE-5), even if
   *   both descriptors share the same `type` symbol.
   */
  #pillarSlot(descriptor: StepDescriptor): 'ok' | 'occupied-same-descriptor' {
    const {stage, type} = descriptor;
    if (!PILLAR_STAGES.has(stage)) return 'ok';
    const bucket = this.#buckets.get(stage);
    if (bucket === undefined || bucket.length === 0) return 'ok';
    const occupant = bucket[0];
    invariant(
      occupant !== undefined,
      'pillar bucket has non-zero length but its first element is undefined',
    );
    if (occupant === descriptor) return 'occupied-same-descriptor'; // PIPE-6: reference identity.
    throw new PillarCollisionError(stage, occupant.type, type); // PIPE-5
  }

  #insertAt(
    stage: Stage,
    descriptor: StepDescriptor,
    where: 'head' | 'tail',
  ): void {
    const bucket = this.#buckets.get(stage);
    if (bucket === undefined) {
      this.#buckets.set(stage, [descriptor]);
      return;
    }
    if (where === 'tail') bucket.push(descriptor);
    else bucket.unshift(descriptor);
  }

  /**
   * PIPE-18's "first existing instance", resolved in flattened order -- `STAGE_ORDER` first, then
   * position within the stage bucket. A type installed in more than one stage therefore anchors on its
   * earliest-staged instance, and an edit declaring one of the later stages is a cross-stage edit even
   * though an instance does sit in that stage.
   */
  /**
   * The bucket `anchor` was found in. `#requireAnchor` has already located an entry there, so the
   * absence of the bucket would be an internal inconsistency rather than a caller error — which is
   * what the invariant says, once, instead of three times.
   */
  #requireAnchorBucket(anchor: {stage: Stage}): StepDescriptor[] {
    const bucket = this.#buckets.get(anchor.stage);
    invariant(
      bucket !== undefined,
      'anchor stage bucket must exist -- #requireAnchor just located an entry in it',
    );
    return bucket;
  }

  #requireAnchor(type: symbol, operation: string): AnchorLocation {
    for (const stage of STAGE_ORDER) {
      const bucket = this.#buckets.get(stage);
      if (bucket === undefined) continue;
      const index = bucket.findIndex(entry => entry.type === type);
      if (index !== -1) return {stage, index};
    }
    throw new AnchorNotFoundError(type, operation); // PIPE-21
  }

  #requireSameStage(anchorStage: Stage, incomingStage: Stage): void {
    if (anchorStage !== incomingStage)
      throw new CrossStageEditError(anchorStage, incomingStage); // PIPE-18/19
  }
}
