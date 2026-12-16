---
"@monorise/core": patch
"@monorise/react": patch
"monorise": patch
---

- A unique-field lookup preserves a newer cached entity when its replicated row is stale.
- The tag worker acknowledges events for entities that no longer exist and releases its lock after processing failures.
