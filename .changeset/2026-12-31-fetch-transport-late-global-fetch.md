---
"@dexpace/transport-fetch": patch
---

`fetchTransport()` now resolves `globalThis.fetch` on each `send()` call instead of binding it at
construction time when no explicit `options.fetch` is provided.

Previously, constructing a transport (or a client wrapping it) at module load captured the original
`globalThis.fetch`, causing it to bypass mocks or shims installed on `globalThis.fetch` later by
test runners. When `options.fetch` is omitted, `fetchTransport()` still checks that
`globalThis.fetch` is a function at construction and rejects with a terminal `TypeError` if it is
removed before a send; explicit `options.fetch` implementations remain pinned and unaffected by
subsequent changes to `globalThis.fetch`.
