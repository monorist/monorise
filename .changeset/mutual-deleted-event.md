---
"@monorise/core": patch
"monorise": patch
---

Deleting a mutual now sends `mutual-deleted:<byEntityType>:<entityType>`, from `DELETE /mutual/...` and from a transaction's `deleteMutual`. Both used to send `mutual-updated:<byEntityType>:<entityType>` with only the keys, so a subscriber couldn't tell a delete from an update. `MUTUAL_DELETED` was defined but never sent.

**Subscribers that relied on `mutual-updated` for deletes need to subscribe to `mutual-deleted` as well.** The payload is unchanged: `{ byEntityType, byEntityId, entityType, entityId }`.
