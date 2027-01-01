---
"@dexpace/core": patch
---

Strip any caller-supplied `x-dexpace-internal-redirect-cross-origin` header when a call enters `Runtime.send()`.

Previously, the redirect step communicated a cross-origin redirect hop to the auth step solely via the
internal `x-dexpace-internal-redirect-cross-origin` header without sanitizing inbound requests at the
pipeline entry boundary. An application copying headers from an incoming request onto an outgoing one
could therefore allow a caller-supplied header (in any casing) to silently disable credential stamping,
skip `401`/`407` challenge handling, and bypass the `AUTH-28` HTTPS guard on the first hop, or forward
the internal marker header onto the wire when no auth or strip-marker step was installed.

**Consumer-observable:** `Runtime.send()` now drops `x-dexpace-internal-redirect-cross-origin`
case-insensitively before executing any pipeline step (including on empty pipelines) whenever a call
starts from outside, while preserving genuine outer-to-inner cross-origin markers across nested
`Runtime` instances (`PIPE-26`) and continuing to sanitize sidecar `Runtime.send()` calls invoked from
inside steps. Genuine cross-origin redirects (`REDIR-11` / `AUTH-29`) continue to suppress credentials
and clear the marker before dispatch.

Fixes #194.
