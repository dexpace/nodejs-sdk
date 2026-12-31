---
"@dexpace/core": patch
---

Stop reading error bodies past the 1 MiB cap in `toHttpError()`, and close discarded retry responses
unread instead of draining them (#118).

- `toHttpError()` (and `decodeSuccessResponse()` / `statusMappingStep()` through it) previously kept
  pulling chunks past the 1 MiB cap (`HTTP-52`/`BODY-30`/`RECOV-16`) to drain the stream, reading
  multi-hundred-megabyte payloads in full and hanging indefinitely on endless error bodies. The read
  loop now exits once 1 MiB has been buffered and lets `response.close()` cancel the remaining stream.
- The retry engine (`retire()` in `runWithRetry`) previously called `toHttpError()` with no signal or
  deadline on every retryable response it discarded, so a slow or trickling 503 body stalled retries
  and hung `send()` past `timeoutMs` and `totalTimeoutMs`. Discarded retry responses are now closed
  unread before backoff (`RETRY-35`), while still recording an `HttpStatusError` (with `body()`
  undefined, or `RetryDiscardedResponseError` for widened non-error statuses) in `retryAttempts()`'s
  prior-attempt trail (`RETRY-34`). Surviving terminal responses remain live and unread (`RETRY-36`).
