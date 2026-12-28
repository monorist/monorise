---
"@monorise/core": patch
"monorise": patch
---

An update that moves an entity's expiry now moves it on the entity's copies too. For an entity type with `ttl`, the list row, unique-value rows, email row and search rows each carry `expiresAt`, but the replication processor copied only the new data, so they kept the expiry from when they were written. When a sliding expiry pushed the entity's `expiresAt` later, DynamoDB deleted the copies first, while the entity still existed: it dropped out of lists and search, its unique values were freed for another entity to claim, and its email no longer found it and could be registered again.

The replication processor now sets the entity's `expiresAt` on those copies, or removes it when the entity has none, in the same conditional write that copies the data, so an older change replicated late can't move it back. It costs no extra reads. For a type with email login, it also finds the email row by key, as it does the list and unique-value rows, so a change made right after the create reaches it before the replication index lists it. If the email has changed since the create, that key names no row, and the write's condition fails without writing. The entity's rows under related entities and its tag rows are unchanged: on a relationship's row, `expiresAt` marks the relationship deleted.

Copies written before this change get the entity's current expiry the next time the entity is updated; nothing backfills them. A copy that DynamoDB has already deleted isn't written again.
