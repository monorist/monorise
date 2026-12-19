---
"@monorise/react": patch
"monorise": patch
---

Fetching an entity (`getEntity`, or a unique-field lookup) and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do. Each copy carries the entity's `updatedAt`, and a fetch keeps a copy that is newer than what it read.
