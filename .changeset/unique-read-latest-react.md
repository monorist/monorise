---
"@monorise/react": minor
"monorise": minor
---

A lookup by unique field can now read the latest write from React. Core accepts `?latest=true` on unique-field lookups (#445), but React couldn't send it: the service built the URL with no parameters, `useEntityByUniqueField` took no `latest`, and the store-level lookup wasn't exported. A plain lookup reads the unique value's copy, which Core updates a moment after each write, so a lookup right after a change kept returning the old copy.

- `useEntityByUniqueField(type, field, value, { latest: true })` and `refetch({ latest: true })` read the entity's latest write, strongly consistently.
- `getEntityByUniqueField(type, field, value, opts)` is exported. With `latest: true` it reads even when a copy is cached, and keeps the answer in the cache, as `getEntity` does.
- A latest lookup isn't shared with a plain one in flight.
