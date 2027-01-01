---
"@dexpace/core": patch
---

Wire `CFG_KEY_MAX_RETRY_ATTEMPTS` (`DEXPACE_MAX_RETRY_ATTEMPTS`, `CFG-13`/`CFG-14`) into the retry
default attempt budget.

- When `maxAttempts` is omitted in `retrySettings()` or `retryStep()` (and no per-call
  `RequestOptions.maxRetries` overrides it), the default attempt cap is resolved tolerantly from
  `getGlobalConfiguration().getInt(CFG_KEY_MAX_RETRY_ATTEMPTS, 3)`.
- Any absent, empty, non-integer, or `< 1` configuration value falls back to
  `DEFAULT_RETRY_SETTINGS.maxAttempts` (`3`) without throwing, matching `loggingStep()`'s resolution
  of `CFG_KEY_LOG_LEVEL`.
- Explicit `settings.maxAttempts` and per-call `RequestOptions.maxRetries` continue to take
  precedence and remain strictly validated.
- `retryStep()` resolves ambient `CFG_KEY_MAX_RETRY_ATTEMPTS` at call time when `maxAttempts` is
  omitted, so updates to `setGlobalConfiguration()` or `process.env.DEXPACE_MAX_RETRY_ATTEMPTS`
  (when wired via `setGlobalConfiguration(defaultConfiguration())`) take effect without rebuilding
  the step.
