---
"@monorise/react": minor
"monorise": minor
---

The query hooks take `refetchAfterMs`: when a component mounts, or what the hook reads changes, the hook reads again if the cached data was read from the server at least that long ago, showing the cached data meanwhile. Without it, a hook still reads once and keeps the data until `refetch()`.

```ts
useEntities(Entity.USER, { limit: 20 }, { refetchAfterMs: 60_000 });
```

It works on `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities`. It isn't a timer: nothing is read while the component stays mounted. Components reading the same data share its age.

`useMutual` also takes `forceFetch` and returns `refetch`, as the other hooks do, and `getMutual` takes `forceFetch`.
