---
"@dexpace/body-file": patch
---

Fix `fileBody().writeTo()` to close its sink on success (including empty and zero-count slices) so
it satisfies the `Body.writeTo` contract alongside every other body factory.

Previously, `fileBody().writeTo()` released its writer lock without calling `writer.close()`, which
left the caller-supplied `WritableStream` open forever and hung consumers (such as upload-progress
wrappers) waiting for `close`. Failure teardown is also hardened so an error thrown by `sink.abort()`
cannot displace the primary read or short-write failure (`RECOV-12`), while continuing to destroy
the underlying file stream and release the writer lock on every exit path.
