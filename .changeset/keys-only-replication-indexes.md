---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

Replication writes its indexes far less.

- **Refreshing copies:** the two replication indexes now project only keys, so refreshing a copy's data no longer writes an index. That saves one index write per copy: an entity with a list row, a unique value, a tag and 10 relationships saves 13 on each change.
- **List and unique-value rows** are no longer in an index. The replicator finds them by key, which saves an index write each when they're created and deleted, and reaches a row the index doesn't list yet.
- **WebSocket connections:** the two records written on connect are no longer in an index either.

**Deploying this replaces both indexes.** DynamoDB can't change what an index projects, so the deploy deletes and rebuilds them, one after the other. The table and its data stay. Until an index is rebuilt, which takes minutes, or longer for a large table:

- a change to an entity isn't copied to its lists, tags and relationships, and a removed entity's copies stay. Failed changes are retried, then go to the replicator's dead-letter queue;
- a closed WebSocket connection's subscriptions can stay until they expire.

So deploy while the app is quiet. A copy that missed a change is corrected the next time its entity changes, but a removed entity's leftover copies need deleting by hand. This applies to any upgrade from an earlier version, stable 4.x included.

A table imported with `fromTableName` keeps its own indexes and keeps working. Rebuild them as keys-only to get the first saving.

Deploy `@monorise/core` and `@monorise/sst` together: an earlier Core doesn't refresh copies through keys-only indexes. For the same reason, don't roll back Core alone.
