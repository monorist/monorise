---
"@monorise/core": patch
"monorise": patch
---

Search no longer keeps old data, or a deleted entity, when an entity changes twice in quick succession. The replication processor finds an entity's copies through an index that lags slightly, so it could miss a search row it had written a moment earlier: the row then kept the older data until the entity changed again, or stayed in the search index after the entity was deleted. It now works out the search rows' keys from the entity's words as well.
