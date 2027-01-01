---
"@dexpace/core": patch
---

`Clock.sleep` (`defaultClock.sleep`) now rounds positive fractional durations up with `Math.ceil()`
before scheduling `setTimeout`, preventing fractional waits such as computed backoff delays from
waking early due to `setTimeout`'s integer-millisecond truncation (for example, `sleep(3.9)` now
schedules `4` ms instead of truncating to `3` ms; `0` stays `0` ms, negative and non-finite inputs
still reject with `RangeError`, and oversized waits continue to chunk cleanly across `MAX_SLEEP_MS`).
