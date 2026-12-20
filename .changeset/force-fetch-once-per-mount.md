---
"@monorise/react": patch
"monorise": patch
---

`forceFetch` on `useEntity`, `useEntityByUniqueField`, `useEntities` and `useMutuals` reads again once each time a component mounts, and again when what the hook reads changes, such as its ID, `params`, `limit` or `customUrl`. It used to read on every render when the options were written inline, e.g. `useEntity(type, id, { forceFetch: true })`, and each answer caused the next render and read, without end. `useTaggedEntities` already behaved this way. Meanwhile each hook shows what was read before, so `forceFetch` is a refetch on mount that keeps the cached data visible.
