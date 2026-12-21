---
"@monorise/core": patch
"monorise": patch
---

Deleting a mutual now sends `mutual-deleted:<byEntityType>:<entityType>`, from `mutualService.deleteMutual` (which `DELETE /mutual/...` calls) and from a transaction's `deleteMutual`. Both used to send `mutual-updated:<byEntityType>:<entityType>` with only the keys, so a subscriber could tell a delete from an update only by its missing `parsedMutualPayload`. `MUTUAL_DELETED` was defined but never sent.

**Subscribers that relied on `mutual-updated` for deletes need to subscribe to `mutual-deleted` as well.** The payload is unchanged: `{ byEntityType, byEntityId, entityType, entityId }`.
