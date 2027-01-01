---
"@dexpace/core": patch
---

Fix two redirect-handling bugs in `redirectStep` (#144):

- Release superseded intermediate redirect responses via `releaseQuietly()` instead of a bare `await response.close()`, so a teardown rejection when cancelling a discarded 3xx body no longer aborts the call or prevents the next hop from being sent (`REDIR-22`).
- Key redirect loop detection by `(method, normalized URL)` rather than URL alone, so Post-Redirect-Get (`POST /form` -> `303 /form` -> `GET /form`) succeeds under `allow303: true` while true cycles (such as `GET /form` -> `302 /form`, `GET /form` -> `303 /form`, or `POST /form` -> `307 /form`) continue to stop and return the current response open (`REDIR-16` deviation recorded in `docs/deviations.md`).
