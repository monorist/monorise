---
"@monorise/react": patch
"monorise": patch
---

React now remembers the server copies it gets from entity lists (`useEntities` and `listMore`), search results, live updates (`useEntityFeed` and `useEntitySocket`) and create responses, as it already did for writes, `getEntity`, tag lists and unique lookups. Before, a newer copy from one of those could be replaced by an older one read after it. For example, a live update showed version 3, then a forced `getEntity` read a lagging version 2 and replaced it.

Each of those reads now also stores only the newest copy, judged by the copy's own version against the cached one, including `useEntitySocket`'s own list reads (its first page, `fetchMore` and the refresh on reconnect) and a create response that arrives after a live update. A list keeps a cached copy only when it's newer than the one it read, where it used to always keep the cached copy. A local change keeps the version of the copy it was made on: a newer server copy replaces it, and an older one, such as a lagging search result, doesn't, as for the other reads. Lists and searches through a `customUrl` behave as before: a list keeps a cached copy over the endpoint's row, whose shape may be partial.
