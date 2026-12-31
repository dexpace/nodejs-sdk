---
"@dexpace/core": minor
---

Detect re-entrant bearer `TokenProvider` calls and prevent hung token fetches from blocking later
requests (AUTH-34, AUTH-35, #132).

- **Re-entry detection.** `BearerTokenCache` now assigns its single-flight slot before invoking the
  provider and guards the provider execution with an `AsyncLocalStorage` scope (via
  `createAsyncScopedStore`). A provider that calls back into its own client without a per-call
  `NO_AUTH` override now fails immediately with `AuthResolutionError` naming the cycle and pointing
  to `NO_AUTH` — both on synchronous re-entry (previously `RangeError: Maximum call stack size
  exceeded`) and after an `await` (previously a permanent deadlock) — while leaving the cache slot
  clean for subsequent calls. Providers calling a different authenticated client continue to work.
- **Fetch-scoped `AbortSignal`, waiter tracking, and default 30 s timeout.** `TokenProvider` now
  accepts an optional fetch-scoped `AbortSignal` (`(signal?: AbortSignal) => Promise<BearerToken>`,
  backwards-compatible with zero-argument providers). Each fetch owns an `AbortController` whose
  signal aborts when the last waiting caller cancels or when the default 30-second fetch timeout
  elapses. While at least one coalesced caller remains waiting, another caller aborting stops only
  its own wait. When the last waiter leaves or the timeout fires, the cache clears its in-flight
  slot (even if the provider ignores `signal`), aborts the fetch signal, cancels the deadline timer,
  and rejects timed-out callers with `TransportFailureError` so a stuck fetch can no longer disable
  the client.
- **`AuthStepSettings.clock`** now optionally accepts `Clock['sleep']` alongside `now()` so callers
  sharing a `Clock` between retry and auth can drive bearer fetch timeouts deterministically.
- **Documentation.** `docs/sdk-documentation/auth.md` documents the `NO_AUTH` pattern for calling a
  token endpoint through the same client.
