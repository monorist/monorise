---
"@monorise/core": patch
"monorise": patch
---

An upsert no longer removes the relationships its body leaves out. `PUT /entity/:entityType/:entityId` sent a relationship event for every relationship field of the type, including fields the body didn't name, and the relationship processor took each missing list as empty: a `PUT` that only renamed an entity removed all its links. It now sends events only for the fields the body names, so an empty list still removes a field's links. That includes a field whose schema fills in a default, such as `.default([])`: a body that leaves it out no longer resets its links to the default. It also applies a field's `toMutualIds`, as they do.
