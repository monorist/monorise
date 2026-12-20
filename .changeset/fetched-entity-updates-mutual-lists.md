---
"@monorise/react": patch
"monorise": patch
---

`getEntity` and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do.

- A fetch older than a copy the server already returned, from a lagging replica or a race with a write, leaves the lists alone. So does a fetch from a `customUrl`.
- A list whose copy already holds the same data isn't replaced, so a repeat fetch doesn't re-render it.
