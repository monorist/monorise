---
"@monorise/react": patch
"monorise": patch
---

`getEntity` and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do.

- A fetch older than a copy this client's fetches or writes already got from the server, from a lagging replica or a race with a write, leaves the lists alone. So does a fetch or upsert through a `customUrl`, or any response without a data object.
- A `getEntity` through a `customUrl` no longer shares its in-flight request with a plain `getEntity` for the same entity.
- A list whose copy already holds the same data isn't replaced, so a repeat fetch doesn't re-render it.
