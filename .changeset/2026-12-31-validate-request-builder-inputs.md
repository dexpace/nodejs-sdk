---
"@dexpace/core": patch
---

Validate `RequestBuilder.method()`, `RequestBuilder.body()`, and `RequestBuilder.headers()` eagerly
at runtime so plain JavaScript callers receive a clear `TypeError` at construction instead of
failing late or diverging between `@dexpace/transport-fetch` and `@dexpace/transport-undici`
(HTTP-2, HTTP-7, HTTP-9).

- `RequestBuilder.method()` now rejects lower-case methods (`'get'`, `'post'`), unknown tokens,
  empty strings, and non-strings with a `TypeError` listing the allowed uppercase `Method` values,
  preventing lower-case methods from bypassing `RequestBodyNotAllowedError` or failing differently
  per transport.
- `RequestBuilder.body()` now rejects defined values that are not a `Body` object with a `writeTo`
  function (such as plain strings, numbers, `null`, arrays, or plain objects) with a `TypeError`
  suggesting `stringBody()`, `byteArrayBody()`, or `streamBody()`, without echoing string body
  contents, instead of failing late in `Transport.send()` as a retryable `TransportFailureError`.
- `RequestBuilder.headers()` now rejects values that are not a `Headers` instance with a `TypeError`
  suggesting `Headers.newBuilder().build()`.
- `buildRequest()` inherits all three checks automatically because it constructs through
  `Request.newBuilder()`.
