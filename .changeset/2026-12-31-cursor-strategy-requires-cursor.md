---
"@dexpace/core": minor
---

`cursorStrategy`'s `extract` return type now requires the `cursor` property (`readonly cursor: string | null | undefined`) instead of allowing it to be omitted.

Previously, `cursor` was optional (`cursor?: string | null | undefined`). Returning an object with a misspelt cursor property through a local variable (such as `const page = {items, nextCursor}; return page;`) bypassed TypeScript's excess-property check, compiled cleanly, and silently ended pagination after page 1.

**Consumer-observable:** omitting `cursor` from `cursorStrategy`'s `extract` return value is now a compile-time error. Callers that end pagination explicitly pass `cursor: null`, `cursor: undefined`, or `cursor: ''`. Runtime behavior is unchanged. Kept as **minor** rather than major because `@dexpace/core` is still pre-1.0 (`0.0.0`).
