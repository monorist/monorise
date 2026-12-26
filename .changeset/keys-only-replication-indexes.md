---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

Replication writes its indexes far less.

- **Refreshing copies:** the two replication indexes now project only keys, so refreshing a copy's data no longer writes an index. That saves one index write per copy: an entity with a list row, a unique value, a tag and 10 relationships saves 13 on each change.
- **List and unique-value rows** are no longer in an index. The replicator finds them by key, which saves an index write each when they're created and deleted, and reaches a row the index doesn't list yet.
- **WebSocket connections:** the two records written on connect are no longer in an index either.

**Deploying this replaces both indexes.** DynamoDB can't change what an index projects, so there are two new ones, `ENTITY_REPLICATION_KEYS_INDEX` and `MUTUAL_REPLICATION_KEYS_INDEX`. The deploy deletes the old two, then builds these. The table and its data stay. In between, which takes minutes, or longer for a large table:

- a change to an entity isn't copied to its lists, tags and relationships, and a removed entity's copies stay. Each failed change is retried, up to 10 times. If the indexes aren't ready by then, it goes to the replicator's dead-letter queue;
- a closed WebSocket connection's subscriptions can stay until they expire.

So deploy while the app is quiet. A copy that missed a change is corrected the next time its entity changes, but a removed entity's leftover copies need deleting by hand. This applies to any upgrade from an earlier version. Stable 4.x is hit harder: its replicator doesn't retry a failed change, so every change made in between is missed.

Tables with the old indexes keep working, through the old names: one imported with `fromTableName`, or one made by an earlier `@monorise/sst`. Add the new indexes to an imported table to get the first saving.

Don't roll back Core alone after deploying: an earlier Core doesn't know the new indexes, so replication fails.
