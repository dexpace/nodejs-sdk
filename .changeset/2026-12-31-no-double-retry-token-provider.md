---
"@dexpace/core": patch
---

Stop the enclosing `retryStep` from retrying failures raised by a `BearerCredential.provider`
(`TokenProvider`), eliminating double retries against failing identity providers (issue #184).

Previously, when a `TokenProvider` fetched through its own retrying HTTP client and threw a
retryable error such as `HttpStatusError(503)` or `TransportFailureError`, the enclosing API
client's `retryStep` treated that error as a retryable attempt of the API call and re-ran the
provider again — making 9 (`3 × 3`) token requests and 0 API requests under default
`standardResilience` settings.

`BearerTokenCache` now marks throwables raised by `TokenProvider` (for both initial token fetches
and 401 forced refreshes, whether thrown synchronously or rejected asynchronously) in an internal
`WeakSet` side table before rethrowing the original error unwrapped (`AUTH-11`).
`isRetryableFailure` treats marked token-provider errors as terminal, so a failing token fetch fails
the call after the token client's own retries and nothing more, while regular API transport and 5xx
failures continue to retry normally. No public API surface changed.
