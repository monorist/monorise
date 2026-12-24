---
"@monorise/react": patch
"monorise": patch
---

React now remembers the server copies it gets from entity lists (`useEntities` and `listMore`), search results, live updates (`useEntityFeed` and `useEntitySocket`) and create responses, as it already did for writes, `getEntity`, tag lists and unique lookups. Before, a newer copy from one of those could be replaced by an older one read after it. For example, a live update showed version 3, then a forced `getEntity` read a lagging version 2 and replaced it.

Each of those reads now also stores only the newest copy. A list keeps a cached copy only when it's newer than the one it read, where it used to always keep the cached copy. A local change keeps the version of the copy it was made on, so the next server copy read after it replaces it, as for the other reads.
