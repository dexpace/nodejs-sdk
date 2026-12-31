---
"@dexpace/core": patch
---

`Runtime.send()` now rejects with `AuthResolutionError` when a call declares an authentication
requirement without an anonymous (`NO_AUTH`) alternative and no `AUTH`-stage step is installed in
the pipeline or in any nested `Runtime` transport beneath it (AUTH-4, AUTH-5, AUTH-6).

Previously, a pipeline built without an `AUTH` step (including an empty pipeline or one with only
other pillars such as `retryStep()`) ignored `RequestOptions.auth` and `RequestOptions.operationAuth`
and dispatched the request anonymously to the transport. `Runtime.send()` now delegates to
`resolveAuthRequirement()` against an empty available-scheme set before running any step or
dispatching to the transport, matching the error shape (`requiredSchemes` in declared preference
order, `availableSchemes: []`) produced by `standardResilience()` with no configured credentials.

Nested `Runtime` transports (`PIPE-26`, `PipelineBuilder.seedFrom(..., 'nest')`) continue to work in
both directions: an outer pipeline without an `AUTH` step delegates when an inner `Runtime` owns one,
and an inner `Runtime` without an `AUTH` step does not falsely reject calls already authenticated by
an enclosing `Runtime` while still rejecting direct unauthenticated calls.
