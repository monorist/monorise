---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

Replication writes its indexes far less.

- **Refreshing copies:** the two replication indexes now project only keys, so refreshing a copy's data no longer writes an index. That saves one index write per copy: an entity with a list row, a unique value, a tag and 10 relationships saves 13 on each change.
- **List and unique-value rows** are no longer in an index. The replicator finds them by key, which saves an index write each when they're created and deleted, and reaches a row the index doesn't list yet.
- **WebSocket connections:** the two records written on connect are no longer in an index either.

### Upgrading

**The deploy replaces both indexes.** DynamoDB can't change what an index projects, so there are two new ones, `ENTITY_REPLICATION_KEYS_INDEX` and `MUTUAL_REPLICATION_KEYS_INDEX`. The deploy deletes the old two, then builds these. The table and its data stay. This applies to any upgrade from an earlier version, stable 4.x included.

- **Deploy while the app is quiet.** Until the indexes are built, which takes minutes, or longer for a large table, changes aren't copied to lists, tags and relationships, and a removed entity's copies stay. Each failed change is retried, up to 10 times, then goes to the replicator's dead-letter queue. The replicator in 4.x doesn't retry, so it misses every change made in between.
- **After the deploy,** a copy that missed a change is corrected the next time its entity changes. A removed entity's leftover copies need deleting by hand.
- **Don't roll back Core, alone or with SST.** An earlier replicator can't find the list and unique-value rows written since the upgrade, so their data goes stale, and after an entity is removed it can stay listed and its unique values stay taken. An earlier Core alone also doesn't know the new indexes, so replication fails.
- **Removing a field from `uniqueFields`:** rows written for that field since the upgrade are no longer found, by the replicator or when an entity is deleted. Delete its `UNIQUE#<field>#<value>` rows when you remove the field, or their values are still taken if you make it unique again.

Tables with the old indexes keep working, through the old names: one imported with `fromTableName`, or one made by an earlier `@monorise/sst`. Add the new indexes to an imported table to get the first saving.
