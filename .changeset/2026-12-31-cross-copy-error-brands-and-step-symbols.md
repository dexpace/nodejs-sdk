---
"@dexpace/core": patch
---

Brand every `@dexpace/core` error class with a cross-realm `Symbol.for(...)` prototype marker and
per-class `[Symbol.hasInstance]`, and switch all well-known step-type symbols to `Symbol.for(...)`
(RETRY-2, TRANSPORT-20, PIPE-6, PIPE-18).

When a bundler, monorepo, or forced install loads two distinct copies of `@dexpace/core` in the
same process, `instanceof` checks (including `retry/classify.ts`'s `HttpStatusError` and `IoError`
classification and every `is*Error` guard) previously returned `false` across copies — causing
retries to stop after the first `TransportFailureError` without any error — and `PipelineBuilder`
operations (`remove`, `replace`, `insertBefore`, `insertAfter`, and pillar deduplication) silently
missed steps constructed by the other copy.

- Every error class in the `DexpaceError` hierarchy (all 40 classes, including `DexpaceError` and
  `TransportFailureError extends IoError`) now installs its own non-enumerable
  `Symbol.for('dexpace.error.<ClassName>')` prototype brand and per-class `[Symbol.hasInstance]`
  via a `static {}` block, preserving ancestor matching, exact subclass separation, the two-level
  `EndOfStreamError`/`IoError` boundary, and normal `instanceof` semantics for downstream user
  subclasses. Emitted `.d.ts` files and `packages/core/etc/core.api.md` are unchanged.
- All well-known step-type symbols (`AUTH_STEP_TYPE`, `RETRY_STEP_TYPE`, `REDIRECT_STEP_TYPE`,
  `STRIP_MARKER_STEP_TYPE`, `LOGGING_STEP_TYPE`, and `CLIENT_IDENTITY_STEP_TYPE`) now resolve
  through `Symbol.for(...)` under their existing keys.
