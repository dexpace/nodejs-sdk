---
"@dexpace/core": patch
---

Replace the per-byte async SSE line reader with a synchronous chunk-based line splitter and parser fed directly from `ReadableStreamDefaultReader<Uint8Array>` chunks (#126, #148).

- Eliminates per-byte `await` / promise allocations during SSE parsing so parsing cost scales with chunks and lines rather than bytes (over 90x–100x faster on streamed event payloads).
- Silently skips zero-length `Uint8Array(0)` chunks delivered by Web Streams instead of terminating the SSE stream with `SourceContractViolationError`.
- Preserves all SSE grammar rules (`SSE-1`–`SSE-39`), `maxLineBytes` enforcement, pull-based backpressure, resource teardown, and the exact public API surface (`packages/core/etc/core.api.md` is unchanged).
