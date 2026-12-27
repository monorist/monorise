---
"@monorise/react": minor
"monorise": minor
---

- **`useEntities` drops entities deleted elsewhere when it reads its list again**, with `refetch()`, `forceFetch` or `refetchAfterMs`. They used to stay until a reload. Only the IDs the page covers are checked, and entities never read from the server stay. A mounted `useEntity` whose entity is dropped returns `undefined`, not necessarily with an `error`. Such a read made while another list read of the type is loading now waits for it, instead of being handed its answer. It also reads again after an earlier list read failed, where it used to do nothing.
- **A deleted entity no longer comes back from a read that lags the delete.** For 30 seconds after this client deletes it, a live event says it's gone or a list read finds it gone, lists, searches and unique lookups that still return it are ignored for that entity, unless it was created again.
- **`useMutuals`, `useMutual` and `getMutual` take `latest: true`**, as `getEntity` does, to read the latest write. Such a read is no longer handed the answer of a plain one in flight. `params: { latest: true }` on a list gets that too.
