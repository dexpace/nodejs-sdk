---
"@dexpace/core": patch
---

`redirectStep()` no longer forwards a request body to a foreign origin on body-preserving redirects
(`301`, `302`, `307`, `308`) when non-`GET`/`HEAD` methods or a custom `predicate` are configured
(#190).

When a body-preserving redirect targets a different origin from the seed request (`REDIR-8`) and the
current request carries a body, `decide()` now returns `{kind: 'return-current', reason:
'cross-origin-body'}` unconditionally (including when a custom `predicate` returns `true`). The
redirect response is returned open to the caller (`PIPE-40`/`REDIR-22`), no request is dispatched to
the foreign host, and `redirectStep()` logs `http.redirect.rejected` alongside a redacted warning
event `http.redirect.crossOriginBodyBlocked`.

Same-origin redirects carrying a replayable body, cross-origin redirects with no request body, and
cross-origin `303` redirects (which drop the body and rewrite to `GET` per `REDIR-5`) continue to
follow as before. No public API exports change.
