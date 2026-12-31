---
"@dexpace/core": minor
---

Restrict cross-origin redirect header forwarding to a fixed known-safe allow-list and add `RedirectSettings.crossOriginHeaders` (REDIR-9 deviation, #186).

Previously, cross-origin redirects stripped only `Authorization`, `Cookie`, and `Proxy-Authorization`, allowing custom credential headers such as `X-Api-Key`, `Api-Key`, `X-Auth-Token`, `X-Functions-Key`, and headers stamped by `PRE_REDIRECT` steps to follow redirects to foreign origins.

On a cross-origin redirect hop, `@dexpace/core` now forwards only headers on a fixed case-insensitive allow-list (`accept`, `accept-encoding`, `accept-language`, `cache-control`, `content-encoding`, `content-language`, `content-length`, `content-type`, `if-match`, `if-modified-since`, `if-none-match`, `if-range`, `if-unmodified-since`, `pragma`, `range`, `traceparent`, `tracestate`, `user-agent`, `x-request-id`). Callers who need a non-standard header (such as a vendor API version header) to cross origin boundaries can opt it in via `RedirectSettings.crossOriginHeaders`:

```ts
redirectStep({
  crossOriginHeaders: ['X-GitHub-Api-Version'],
});
```

`Authorization`, `Cookie`, `Proxy-Authorization`, and the internal cross-origin marker are always stripped cross-origin and rejected if passed in `crossOriginHeaders`. When headers are dropped on a cross-origin hop, `redirectStep` emits an `http.redirect.headersDropped` structured log event carrying the redacted target URL and the dropped header names only (never values). Same-origin redirects and 303 `Content-*` stripping are unchanged.
