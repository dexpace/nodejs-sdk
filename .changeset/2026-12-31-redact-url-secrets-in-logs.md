---
"@dexpace/core": patch
---

Prevent URL secrets from reaching logs and error messages (#191):

- Redact unfollowed `Location` headers in `http.redirect.malformedLocation` (`location` field) instead of logging `location.raw` verbatim (deviation from `REDIR-28`).
- Reduce non-`http:`/`https:` URLs (such as `myapp://callback?code=...`, `data:`, `javascript:`, `mailto:`) to scheme-only in URL and header redaction, and mask userinfo (`***@`) while stripping query/fragment (`?***`) on unparseable URL values in `Location`/`Content-Location` headers (narrowing `OBS-14`/`OBS-16`).
- Reject URLs containing embedded userinfo (`user:pass@`) in `RequestBuilder.url()` and `buildRequest()`, redact URL inputs in all `UrlConstructionError` messages (and omit the secret-bearing native `TypeError` cause), and scrub embedded URL secrets from failure causes logged by `loggingStep()` (narrowing `HTTP-47`).
