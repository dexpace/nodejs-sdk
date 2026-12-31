---
"@dexpace/core": patch
"@dexpace/codec-json": patch
"@dexpace/logging-pino": patch
"@dexpace/logging-debug": patch
"@dexpace/body-file": patch
"@dexpace/transport-shared": patch
"@dexpace/transport-fetch": patch
"@dexpace/transport-undici": patch
"@dexpace/rx": patch
---

Use the `"default"` export condition instead of `"import"` in every publishable package's `exports` map so CommonJS callers on Node versions that support `require(esm)` (Node >= 20.19 / >= 22.12) can load the packages synchronously with `require()` without hitting `ERR_PACKAGE_PATH_NOT_EXPORTED`.

No CommonJS build is added: `require()` resolves to the same ESM module instance as `import()`, preserving `instanceof` checks and branded symbols (`TRISTATE_BRAND`, error hierarchies) without introducing a dual-package hazard.
