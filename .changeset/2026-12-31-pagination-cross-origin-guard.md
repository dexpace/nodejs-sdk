---
"@dexpace/core": patch
---

Refuse cross-origin pagination next-page targets with `PaginationError` so credentials for the
initial origin are never sent to a server-named foreign host (issue #185; `AUTH-29`, deliberate
narrowing of `PAGE-19`).

- `Paginator` now compares every subsequent page's request URL against the RFC 6454 origin
  (`scheme`, case-insensitive `host`, default-port-normalized `port`) of `initialRequest.url`
  before dispatching page 2+. This protects against cross-origin `Link: <...>; rel="next"` headers,
  relative `Link` headers returned after a cross-origin redirect on page 1, custom strategies
  returning foreign next URLs, and caller-set credential headers on `initialRequest`.
- `paginateWithFetchers` applies the same origin check to resolved `nextLink` values against the
  first page's request URL before invoking `next()`, failing closed on unparseable links while
  leaving opaque `continuationToken` values untouched.
- Same-origin links (including relative paths, query-only links, hostname case differences, and
  explicit/omitted default ports such as `:443` on `https://` and `:80` on `http://`) continue to
  work unchanged, and previous pages are closed before `PaginationError` propagates.
