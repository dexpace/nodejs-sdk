---
"@dexpace/transport-shared": patch
"@dexpace/transport-fetch": patch
"@dexpace/transport-undici": patch
---

Enforce `http:` and `https:` URL schemes before dispatch across both transports (#147).

- `@dexpace/transport-shared` exports `@internal` `assertHttpScheme(url: URL)`, rejecting any URL whose scheme is not `http:` or `https:` with a typed, non-retryable `UrlConstructionError` (extends `DexpaceError`, outside `IoError`) whose message names only the scheme so URL payloads and credentials cannot leak (`XCUT-19`).
- `@dexpace/transport-fetch` and `@dexpace/transport-undici` both call `assertHttpScheme(request.url)` after checking for a pre-aborted signal and before header mapping, body preparation, or native dispatch. Non-HTTP(S) schemes such as `data:`, `file:`, `blob:`, `ftp:`, `javascript:`, `ws:`, `wss:` and `about:` now fail once with the exact same non-retryable `UrlConstructionError` on both transports and both Node and Bun — preventing `fetch` from serving `data:`/`file:` with 200 or retrying `file:`/`blob:` as `TransportFailureError`, and preventing `undici` from dispatching `blob:https://…` over HTTPS to the embedded origin.
