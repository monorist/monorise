---
"@monorise/react": patch
"monorise": patch
---

Fetching an entity (`getEntity`, or a unique-field lookup) and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do. `getEntity` also keeps a newer cached copy when the fetch returns an older one.
