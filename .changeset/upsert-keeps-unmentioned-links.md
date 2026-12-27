---
"@monorise/core": patch
"monorise": patch
---

An upsert no longer removes the relationships its body leaves out. `PUT /entity/:entityType/:entityId` sent a relationship event for every relationship field of the type, including fields the body didn't name, and the relationship processor took each missing list as empty: a `PUT` that only renamed an entity removed all its links. It now sends events only for the fields the body names, as `PATCH` and transactions do, so an empty list still removes a field's links. It also applies a field's `toMutualIds`, as they do.
