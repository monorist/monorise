---
"@monorise/core": minor
"@monorise/react": minor
"monorise": minor
---

A relationship now says which version of the related entity its `data` is, so a client can tell whether that copy is newer than one it already has.

**Core.** Relationship rows store `dataUpdatedAt`: the related entity's `updatedAt` when its data was copied. Every write of the copy sets it: creating the link (through the API, the relationship processor or a transaction, including for an entity the same transaction creates), bringing a new link up to date after the entity changed while it was being written, and the replicator's refresh after a change to the entity. Relationship reads (get, list, create) and WebSocket `mutual.*` messages return it. The row's own `updatedAt` and `mutualUpdatedAt` work as before, so link creates, deletes and their ordering are unchanged. The replicator sets `dataUpdatedAt` on all of an entity's copies, so list, tag, unique-value, email and search rows store it too; it adds a few bytes to each, and isn't returned by those reads.

**React.** A relationship record with `dataUpdatedAt` counts as a server copy of its entity at that version, from `useMutuals`, `useMutual`, `getMutual`, `useMutualSocket` and `useEntityFeed`. A newer copy replaces the cached entity, and an older one leaves it and gives way to the newer data in the relationship list too. A live update changes only an entity already cached. Such a copy doesn't count as a read of the entity for `refetchAfterMs`, as before. `getMutual` no longer puts an entity deleted a moment ago back in the cache, as relationship lists already didn't.

Relationships written before this have no `dataUpdatedAt` until their copy is next written, and behave as before: they aren't remembered as copies, and a live update for one doesn't change the cached entity. No migration is needed. While an older Core still runs, during the deploy or after a rollback, its replicator refreshes copies without changing `dataUpdatedAt`, which then names an older version than the data: a client can take such a copy as older than it is, never as newer.
