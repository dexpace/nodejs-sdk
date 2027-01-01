---
"@dexpace/core": patch
---

Pause proactive bearer token refreshes for 3 seconds after a failure and validate fetched tokens
against the clock at arrival time (AUTH-35, AUTH-37).

- **Refresh failure cooldown:** Inside the 30 s expiring-but-valid refresh margin, a failed
  background refresh now suppresses further proactive refresh attempts for 3,000 ms while
  continuing to stamp the still-valid cached token, instead of invoking the failing `TokenProvider`
  on every request. Cold fetches, expired-token fetches, and 401 eviction-driven refreshes still
  attempt immediately, and any successful fetch or eviction clears the cooldown.
- **Arrival-time expiry check:** `BearerTokenCache` now re-reads the clock when `TokenProvider`
  resolves (for both `stamp()` and post-eviction 401 refreshes) rather than checking `expiresAt`
  against the pre-fetch timestamp, so a token that expires during a slow fetch is rejected with
  `AuthResolutionError` and never cached or sent.
