---
"@monorise/react": patch
"monorise": patch
---

An older copy of an entity no longer replaces a newer one this client already got from the server. Reads can return an older copy because an index lags, or because a fetch straight after a save reads the copy from before it.

- `getEntity` and `useEntity` keep the newer copy, for forced fetches and `customUrl` fetches too. They now return the copy they keep. Before, a stale fetch overwrote the entity in the cache.
- `useTaggedEntities` shows the newer copy. Before, its list took the index's copy even when the cache kept a newer one.
- `useEntityByUniqueField` keeps the newer copy, through a `customUrl` too.
- `useMutuals` items take the newer copy's `data` and `updatedAt` when it's newer than the item's `updatedAt`. Their relationship fields are kept.
- The client counts a copy as the server's when it comes from a write, `getEntity`, a tag list or a unique lookup, because their `updatedAt` is the entity's version. A response from a `customUrl` may have any shape, so it doesn't count. A mutual's `updatedAt` can be the time its link was made, so mutuals don't count. Local changes don't count either, so a fetch still replaces them. A remembered copy counts only while the store still holds the entity, so an app that clears the store (on sign-out, say) doesn't get copies from before it back.
