---
"@monorise/react": patch
"monorise": patch
---

Entities no longer vanish from the React store.

- **Snapshots:** `useEntities`' listing and `getMutual` rebuilt the entity map from a copy taken before their request, so an entity fetched or written while the request was in flight disappeared when it answered. Both now write into the store as it is when the answer arrives.
- **Ranges:** a listing with `skRange` replaced the whole entity map with the rows in its range, so every other entity disappeared, including the ones `useEntity` and `useEntityByUniqueField` were showing. It now merges into the cache, and `useEntities` with `skRange` lists the cached entities whose IDs are in the range. A range read in full (no `lastKey`) still drops cached entities in the range that it didn't return.
- **Duplicates:** `useEntities` listed every value in the map, so an entity looked up by unique field, which is also stored under its `field/value`, appeared twice. It now lists entities by ID only.
