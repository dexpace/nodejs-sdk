---
"@dexpace/core": patch
---

`Paginator` no longer ends normally with partial data on a non-2xx HTTP response or an aborted signal.

- **Non-2xx responses are rejected before `strategy.parse` runs.** A 4xx or 5xx page is converted via
  `toHttpError()` (buffering up to 1 MiB of the error body and closing the response) and throws
  `HttpStatusError`, preventing permissive extractors from silently truncating the collection and
  preventing stricter extractors from losing the HTTP status behind a `TypeError` or
  `DeserializationError`. Any other non-2xx response (1xx, unfollowed 3xx, or out-of-band status) is
  closed and throws `PaginationError`.
- **Aborts at page boundaries and in the post-fetch race now throw instead of returning cleanly.**
  When the walk's `AbortSignal` is aborted before page 1, between pages, or while a page exchange is
  in flight, `Paginator` closes any held or discarded page quietly and rejects via `abortToSdkError()`
  — raising `CancellationError` for caller aborts and `TransportFailureError` for
  `AbortSignal.timeout()`, matching an abort observed inside `transport.send()`. Natural
  end-of-stream and reaching `maxPages` still terminate cleanly.

Closes #119. The `PAGE-26` departure ("ends cleanly" → throws on `AsyncIterable` walks) is recorded
in `docs/deviations.md`.
