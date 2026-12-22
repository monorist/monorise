---
"@monorise/core": patch
"@monorise/base": patch
"monorise": patch
---

Updating an entity's relationship field now gives the relationships it keeps to the `mutualDataProcessor` as stored, and no longer validates their `mutualData` when the field has no processor.

- **With a `mutualDataProcessor`:** a kept relationship is passed to it as stored, with its `mutualId`, `data` and current `mutualData`. Before, it got an empty mutual, so a processor that sets a default for new relationships, such as a role, couldn't tell a kept relationship from a new one and wrote the default over the kept one's value. A processor that ignores `currentMutual` behaves as before.
- **Without a `mutualDataProcessor`:** a kept relationship's `mutualData` isn't written; it only gets the update's `mutualUpdatedAt`, as before. Before, an empty `mutualData` was checked against the mutual's `mutualDataSchema`, so for a schema that requires a field, the update failed on every retry and ended in the dead-letter queue.

New relationships still start from an empty `mutualData`.
