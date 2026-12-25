---
"@monorise/core": patch
"monorise": patch
---

When an entity or relationship changes several times in quick succession, the replication processor copies only its last state. Each change used to be written to every copy in turn, even when a newer one was already in the same batch of stream records: five edits to an entity with 100 copies cost 500 writes, and now cost 100. A change followed by a delete in the same batch isn't copied at all. The search index is still updated for every change.
