---
"@dexpace/transport-undici": patch
---

Stop classifying refused proxy `CONNECT` tunnels as terminal cancellations in `undiciTransport()`.

When an HTTP proxy rejects a `CONNECT` tunnel with a non-200 status (such as `407`, `502`, or
`503`), undici 6.x rejects with `RequestAbortedError` (`UND_ERR_ABORTED`) on a live dispatcher.
`undiciTransport()` previously mapped every `UND_ERR_ABORTED` unconditionally to
`CancellationError('undici dispatcher was destroyed')`, hiding the proxy's status behind `cause`
and preventing `retryStep()` from retrying transient `502`/`503` tunnel failures.

`undiciTransport()` now parses the proxy's status from the CONNECT rejection and classifies it
using `@dexpace/core`'s shared retryability classifier (`isRetryableStatus`):

- Retryable statuses (`502`, `503`, `504`, `408`, `429`, and other retryable 5xx codes) surface as
  `TransportFailureError` naming the proxy's HTTP status, preserving the undici error as `cause`,
  so `retryStep()` can retry them (`TRANSPORT-20`).
- Non-retryable statuses (such as `407 Proxy Authentication Required`, `403`, `400`, `501`, `505`)
  surface as a `DexpaceError` outside the `IoError` tree naming the proxy's HTTP status, preserving
  the undici error as `cause`, so they are neither misreported as cancellations nor retried.
- `UND_ERR_ABORTED` now maps to `CancellationError` only when the dispatcher is actually closed or
  destroyed (or when an owned dispatcher's transport is closing), while `UND_ERR_DESTROYED` and
  `UND_ERR_CLOSED` continue to map to `CancellationError` (`TRANSPORT-8`, `XCUT-1`).
