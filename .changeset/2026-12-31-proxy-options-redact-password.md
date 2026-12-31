---
"@dexpace/core": patch
---

Redact proxy credentials in `console.log()`, `util.inspect()`, and `JSON.stringify()` on
`ProxyOptions` instances returned by `createProxyOptions()` and `resolveProxyOptions()` (CFG-22).

Previously, only `toString()` / string interpolation masked proxy credentials, while inspecting or
serializing a `ProxyOptions` or its `credentials` object exposed `credentials.password`.
`createProxyOptions()` now attaches non-enumerable `toString` and `nodejs.util.inspect.custom` hooks
delegating to `formatProxyOptions()`, and stores `credentials` in a frozen internal implementation
backed by a `#password` private field with a non-enumerable `password` getter, `toString()`,
`toJSON()`, and `nodejs.util.inspect.custom` hook. The public `ProxyCredentials` and `ProxyOptions`
interfaces are unchanged, and `options.credentials.password` remains readable by transports.
