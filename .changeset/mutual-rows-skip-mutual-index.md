---
"@monorise/core": patch
"monorise": patch
---

Relationships cost fewer index writes. Each relationship has a row under both of its entities, and every write to one also wrote the mutual replication index, where only a relationship's synthetic entity (`asEntity`) needs to be found. Those rows now stay out of that index: creating or updating a relationship writes two fewer index entries, and refreshing an entity's data under each related entity writes one fewer per relationship.

There's no index migration, and nothing to run. Relationships written before the upgrade keep working, and leave the index as the entities they show next change.

If you roll back to an earlier version after upgrading, deleting an entity can leave behind a relationship's row under that deleted entity, for relationships written or refreshed by this version. If that entity is then created again with the same ID, its relationships still list the old one, and linking the two again fails with `MUTUAL_EXISTS` until that row is deleted.
