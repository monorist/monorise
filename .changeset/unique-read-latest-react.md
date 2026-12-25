---
"@monorise/react": minor
"monorise": minor
---

A lookup by unique field can now read the latest write from React. Core accepts `?latest=true` on unique-field lookups (#445), but React couldn't send it: the service built the URL with no parameters, `useEntityByUniqueField` took no `latest`, and the store-level lookup wasn't exported. A plain lookup reads the unique value's copy, which Core updates a moment after each write, so a lookup right after a change kept returning the old copy.

- `refetch({ latest: true })` on `useEntityByUniqueField` reads the entity's latest write, strongly consistently. `refetch()` with no argument, and `onClick={refetch}`, work as before. The hook's own `latest: true` sets how it reads; as on `useEntity`, add `forceFetch: true` to force a read on mount.
- `getEntityByUniqueField(type, field, value, opts)` is exported. With `latest: true` it reads even when a copy is cached, and keeps the answer in the cache, as `getEntity` does.
- A latest lookup, or one to a `customUrl`, isn't shared with a lookup in flight to another endpoint or without `latest`.
