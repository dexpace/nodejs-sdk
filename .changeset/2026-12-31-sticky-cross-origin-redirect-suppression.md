---
"@dexpace/core": patch
---

Keep cross-origin redirect credential suppression sticky for the remainder of a redirect chain
(issue #189, `REDIR-8`, `REDIR-11`, `AUTH-29`).

Previously, each redirect hop compared only its target origin against the original request's origin
(`REDIR-8`). If an API endpoint redirected to a foreign host and that foreign host redirected back
to a different path on the original origin (`https://api.example.com/start` -> `https://evil.test/x`
-> `https://api.example.com/admin/export`), the returning hop compared as same-origin and
`authStep` re-attached credentials (Bearer, API key, or Basic/Digest 401 challenge responses) to
the foreign-chosen URL.

`redirectStep` and `decide` now latch cross-origin state on the chain: once any hop crosses to
another origin (different scheme, host, or effective port), every subsequent hop in that chain
stays cross-origin — keeping `Authorization`, `Cookie`, and `Proxy-Authorization` stripped and
carrying the internal cross-origin marker so `authStep` neither stamps preemptive credentials nor
answers `401`/`407` challenges. Chains that never leave the original origin (`A -> A -> A`) are
unaffected and continue to re-stamp credentials per hop.

No public exports or signatures changed (`packages/core/etc/core.api.md` is unchanged). Because
this is deliberately stricter than `REDIR-8`/`REDIR-11`'s per-hop comparison wording, the
departure is recorded in `docs/deviations.md`.
