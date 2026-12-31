---
"@dexpace/body-file": patch
"@dexpace/codec-json": patch
"@dexpace/logging-debug": patch
"@dexpace/logging-pino": patch
"@dexpace/rx": patch
"@dexpace/transport-fetch": patch
"@dexpace/transport-shared": patch
"@dexpace/transport-undici": patch
---

Switch published internal `peerDependencies` (`@dexpace/core`) and transport runtime `dependencies`
(`@dexpace/transport-shared`) from `workspace:*` to `workspace:^`, and rewrite `workspace:` and
`catalog:` specifiers from live workspace manifests before publishing tarballs (Issue #130).

Previously, `@changesets/cli` 3.x fell back to `npm publish` in this Bun workspace, which shipped
raw `workspace:*` ranges and caused `npm install` of published adapter packages to fail with
`EUNSUPPORTEDPROTOCOL`. Changing the ranges to `workspace:^` ensures published tarballs emit caret
semver ranges (e.g. `^0.1.0`) rather than exact pins that would conflict on the first patch release
of `@dexpace/core`.
