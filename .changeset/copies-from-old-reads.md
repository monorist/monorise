---
"@monorise/core": patch
"monorise": patch
---

A new tag row or relationship no longer keeps old data when an entity it copies changes while it's being written. The entity is read again after the write, and the copy is refreshed if the data moved on. If the entity was deleted meanwhile, the new tag row or relationship is removed. This costs one strongly consistent read when tags are added, and one for each entity of a new relationship.
