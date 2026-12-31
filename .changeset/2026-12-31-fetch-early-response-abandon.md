---
"@dexpace/transport-fetch": patch
"@dexpace/transport-shared": patch
---

Abandon streaming request-body producers in `fetchTransport()` when an exchange ends after an early response (TRANSPORT-19).

`fetchTransport()` previously called `prepared.abandon()` only on failed or aborted sends. When a server replied early (for example, HTTP 413 or 204 before draining a streaming upload), reading the response body left `fileBody()` file descriptors open and producers parked indefinitely, and closing the response unread on Node's undici-backed `fetch` released backpressure and let the producer run its entire source to completion.

`fetchTransport()` now ties streaming request-body teardown to the response lifecycle: `prepared.abandon()` runs when the response body ends, errors, or is cancelled (before cancelling the native response body so backpressure cannot release first), and immediately when the response carries no body. In `@dexpace/transport-shared`, `pumpBody().abandon()` also errors both the interposed sink and the `TransformStream` controller before `writer.abort()`, so idle `pipeTo` producers and backpressured producers with a locked readable unblock reliably across Node and Bun.
