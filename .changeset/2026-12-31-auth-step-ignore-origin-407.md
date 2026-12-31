---
"@dexpace/core": patch
---

Stop answering `407 Proxy Authentication Required` responses in `authStep()` (issue #193).

Previously, if an origin server returned `407` with a `Proxy-Authenticate` header, `authStep()`
replayed the request with the API's Basic or Digest credential stamped in `Proxy-Authorization`
(or invoked `challengeHook` / bearer refresh on a `407`). Proxy credentials are a separate axis
configured on the transport (`ProxyOptions.credentials`), and HTTPS requests authenticate with a
real proxy during `CONNECT` rather than through `authStep()`.

`authStep()` now reacts only to `401` challenges (`WWW-Authenticate` → `Authorization`) and returns
any `407` response to the caller untouched and unclosed. The replay HTTPS guard (`XCUT-16` /
`AUTH-28`) still rejects a plaintext `401` replay carrying `Proxy-Authorization`. No public types
or exports changed; the `AUTH-25` deviation is recorded in `docs/deviations.md`.
