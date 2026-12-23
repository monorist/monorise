---
"@monorise/react": patch
"monorise": patch
---

`useEntityByUniqueField` now shows edits made after its lookup. A lookup stores the entity under its ID and under a `field/value` slot, and the hook read the slot, which edits, adjustments, transactions, deletes and live events don't update. So a page that read by unique field kept showing the pre-edit copy, and an entity after it was deleted, until it fetched again. The hook, and the cache check before a lookup, now read through to the entity's ID slot. When the entity was deleted, or no longer holds the value, they find nothing, and the lookup asks Core again.
