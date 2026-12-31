---
"@dexpace/transport-fetch": patch
---

Fix silent empty 200 response bodies in `fetchTransport()` when garbage collection runs before an unread response body is read.

On Node 20.20+, 22, and 24, `undici`'s `fetch` attaches a `FinalizationRegistry` to the native `Response` that cancels its body if that `Response` is garbage-collected before reading starts. Because `fetchTransport()` previously forwarded `fetchResponse.body` directly and dropped `fetchResponse`, any GC cycle between `send()` and reading the body cancelled the stream and delivered 0 bytes with status 200 and no error.

`fetchTransport()` now wraps non-null response bodies in an SDK-owned, demand-driven `ReadableStream` (`highWaterMark: 0`) that retains the native `Response` until the body finishes, errors, is cancelled, or is itself garbage-collected, while acquiring the native reader lazily on the first pull so abandoned unread responses still release their underlying sockets on GC (TRANSPORT-25).
