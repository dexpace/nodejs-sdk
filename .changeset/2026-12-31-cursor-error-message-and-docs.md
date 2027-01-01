---
"@dexpace/core": patch
---

Tailor `CursorAlreadyAdvancedError`'s message to the stage kind, and align TSDoc and SDK guides
with the current runtime behavior (issue #154). No public signatures or exports changed, so
`packages/core/etc/core.api.md` is unchanged.

- **`CursorAlreadyAdvancedError`**: pillar stages (`REDIRECT`, `RETRY`, `AUTH`, `LOGGING`, `SERDE`)
  continue to advise calling `fork()` again for a fresh continuation, while ordinary stages (where
  `ctx.fork` is `undefined`) now explain that `next()` is one-shot and ordinary stages do not have
  `ctx.fork`.
- **`StepContext.context` & `Body.contentLength` TSDoc**: document that pipeline steps always
  observe `context.kind === 'request'` with `context.request` remaining the initial request across
  redirects, and that shipped transports emit `Content-Length` for materialized bodies while framing
  streamed bodies chunked without stamping `body.contentLength`.
- **SDK guides (`docs/sdk-documentation/`)**: move the `X-Request-Id` example in `pipelines.md`
  from `PRE_SERDE` to `PRE_REDIRECT` so retries keep the same ID, add runnable `fetchTransport({fetch})`
  and `undiciTransport({dispatcher: mockAgent})` test-double examples, and remove instructions in
  `write-a-transport.md` that told external transport authors to import `@internal`
  `@dexpace/transport-shared` helpers or the private Bun-only `@dexpace/transport-conformance`
  workspace package.
