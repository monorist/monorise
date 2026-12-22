---
"@monorise/react": patch
"monorise": patch
---

Local copies no longer count as versions. `updateLocalEntity` and `upsertLocalMutual` stamped `updatedAt` as now, so the keep-newer checks in tag lists and unique lookups ignored a real server copy whose `updatedAt` was a moment earlier, and optimistic data stayed over the server's until a later change.

- A local entity keeps the `createdAt` and `updatedAt` of the copy it replaces, so the next server read replaces it. With no copy before it, `updatedAt` is empty.
- A read older than the server copy the local change was made on still leaves the local change in place.
- An upserted local relationship keeps its link's ID, `createdAt`, `updatedAt` and `mutualUpdatedAt`, so anything ordered by them doesn't move. A new local relationship is still stamped now.
