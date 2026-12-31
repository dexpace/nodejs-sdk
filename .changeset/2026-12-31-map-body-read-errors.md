---
"@dexpace/core": patch
"@dexpace/transport-shared": patch
"@dexpace/transport-fetch": patch
"@dexpace/transport-undici": patch
---

Map mid-body connection failures into `TransportFailureError` across both shipped transports and
stop reporting an already-errored stream's repeated stored error as a second release failure
(SERDE-12, TRANSPORT-20, SSE-29).

Previously, dropping a TCP connection mid-body surfaced runtime-specific untyped errors
(`TypeError: terminated` on Node `fetch`, `ECONNRESET` on Bun `fetch`, `SocketError: other side
closed` on `undici`) from `response.text()` / `response.bytes()`, caused `decodeResponse()` to
blame the payload with `DeserializationError` (or a `SuppressedError` around it), and caused
`sseStreamFrom()` to throw a `SuppressedError` wrapping the same failure twice.

- `@dexpace/transport-shared` now provides `@internal` `toBodyReadFailure` and
  `wrapResponseBodyStream` helpers that map native body-read failures to `TransportFailureError`
  (preserving `cause`, without double-wrapping an existing `DexpaceError`).
- `@dexpace/transport-fetch` and `@dexpace/transport-undici` route response body stream errors
  through those helpers so a mid-body connection drop surfaces as `TransportFailureError`
  (`isIoError(err) === true`) whether consumed via `response.text()`, `response.bytes()`,
  `decodeResponse()`, `decodeSuccessResponse()`, or `sseStreamFrom()`.
- `@dexpace/core` (`Response.close()`, `BufferedSource`/`RetentionWindow`, `SseStream`, and
  teardown suppression paths) no longer treats cancelling an already-errored `ReadableStream`
  (which echoes its `[[storedError]]` per WHATWG Streams) as a second release failure, and
  `SseStream` matches `recovery/release.ts`'s identity guard so an identical close rejection is
  never suppressed under itself.
