---
"@monorise/react": patch
"monorise": patch
---

Fetching an entity (`getEntity`, or a unique-field lookup) and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do, so the lists show what the entity cache holds. A list whose copy already holds the same data isn't replaced, so a repeat fetch doesn't re-render it.
