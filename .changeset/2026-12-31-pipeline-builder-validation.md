---
"@dexpace/core": patch
---

Fix `PipelineBuilder` silently ignoring uninstallable steps and distinct pillar collisions
(PIPE-4, PIPE-5, PIPE-6; #128).

- **Pillar idempotency by reference identity (PIPE-5/PIPE-6).** `PipelineBuilder` previously
  compared `StepDescriptor.type` symbols when checking pillar occupancy, so installing a second
  distinct descriptor produced by the same factory — notably
  `PipelineBuilder.seedFrom(standardResilience(transport), 'flatten').append(authStep({...}))` —
  silently kept the first occupant and dropped the new step. Only re-installing the exact same
  `StepDescriptor` object reference is now an idempotent no-op; any distinct descriptor targeting an
  occupied pillar throws `PillarCollisionError` across `append`, `prepend`, `appendAll`,
  `prependAll`, `insertAfter`, `insertBefore`, and `reload` (pointing at `replace()` to swap in
  place). `withRedirect()` now appends its `redirectStep` before removing any pre-existing marker
  guard so a `PillarCollisionError` leaves an existing guard intact.
- **Eager descriptor, stage, and `seedFrom` mode validation.** `PipelineBuilder` now validates every
  registered `StepDescriptor` eagerly (non-null non-array object with symbol `type`, recognized
  `Stage` in `STAGE_ORDER`, and callable `fn`) instead of silently accepting non-step values such as
  `idempotencyKeyStep(...)` or dropping unrecognized/missing stages at `build()`. `PipelineBuilder.seedFrom()`
  also rejects missing or unrecognized `mode` values rather than silently defaulting to `'nest'`
  (PIPE-35).
