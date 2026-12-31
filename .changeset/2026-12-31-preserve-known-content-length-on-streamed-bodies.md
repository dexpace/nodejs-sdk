---
"@dexpace/transport-shared": patch
"@dexpace/transport-fetch": patch
"@dexpace/transport-undici": patch
---

Preserve known `Body.contentLength` as `Content-Length` on streamed request bodies and reject declared-length mismatches across both transports (BODY-35, TRANSPORT-11).

- `mapOutboundHeaders` still drops caller-supplied `Content-Length` (`TRANSPORT-11`), then stamps `body.contentLength` whenever it is a non-negative safe integer (`>= 0`). Streamed bodies with known lengths (`>1 MiB` `byteArrayBody`, `fileBody`, and declared-length `streamBody`, including zero-length streams) now frame by `Content-Length` instead of falling back to chunked encoding.
- `materializeBody` and `pumpBody` enforce a body's declared `contentLength >= 0` against the actual bytes written, refusing overrunning chunks before forwarding them and rejecting under-writes or over-writes with `EndOfStreamError` (surfaced as `TransportFailureError`) on both buffered and streamed paths.
- `undiciTransport` bridges `ReadableStream` request bodies through a demand-driven Node `Readable` and both transports latch producer errors via `pumpBody`'s `onProducerError` hook so declared-length failures abort pending native dispatches cleanly without leaking unhandled rejections across Node and Bun.
