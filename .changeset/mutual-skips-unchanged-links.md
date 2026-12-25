---
"@monorise/core": patch
"monorise": patch
---

Updating a relationship field no longer rewrites the relationships it doesn't change. Adding one relationship to an entity with 100 used to write all 101; now it writes the new one.

- A relationship the update keeps is written only if its `mutualData` changes. Otherwise its `mutualUpdatedAt` stays as it was, and no `mutual.updated` live update is sent for it.
- When both entity types have a field for the same relationship, nothing changes: kept relationships are still given the update's `mutualUpdatedAt`, so an older update from the other side that arrives late can't remove them.
- The lock on an entity's relationships now remembers the last update it ran for 14 days after it's released, so an older update of the same field is skipped even if it's sent again from a dead-letter queue.
