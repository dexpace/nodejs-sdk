---
"@dexpace/transport-fetch": patch
"@dexpace/transport-shared": patch
"@dexpace/transport-undici": patch
---

Perform a bounded drain on `Response.close()` before cancelling the underlying body stream in both `fetchTransport()` and `undiciTransport()`.

Previously, calling `response.close()` while a short response body was still in flight immediately cancelled or destroyed the native stream, tearing down the HTTP/1.1 socket rather than returning it to the keep-alive pool — opening ~20 new connections across 20 sequential requests when a 28-byte body arrived 3 ms after headers (#153, `TRANSPORT-25`).

Both transports now wrap response bodies in a shared demand-driven drainable stream (`@dexpace/transport-shared`) that discards up to 128 KiB for up to 100 ms on `close()` before cancelling the native stream (skipping the drain immediately when an unambiguous `Content-Length` already exceeds 128 KiB and no bytes have been read). Short arriving bodies reach EOF and return their keep-alive connection cleanly, while stalled, endless, or oversized bodies are bounded by both size and time so `close()` settles promptly without hanging.
