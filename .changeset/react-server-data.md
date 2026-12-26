---
"@monorise/react": minor
"monorise": minor
---

Pages can now render on the server with their data, in any React framework. `createServerReader`, from the new `monorise/react/server` entry, reads entities, lists and relationships in a loader or server component by calling your own proxy handler, so the same sign-in and rules apply as in the browser. Pass its `serverData()` to `ServerDataProvider`, and `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities` render with it in the server's HTML and don't fetch it again in the browser. One visitor's data never enters the store the server shares between requests.
