---
"@monorise/react": minor
"@monorise/proxy": minor
"monorise": minor
---

Pages can now render on the server with their data, in any React framework. `createServerReader`, from the new `monorise/react/server` entry, reads entities, lists and relationships in a loader or server component by calling your own proxy, so the same sign-in and rules apply as in the browser. Pass its `serverData()` to `ServerDataProvider`, and `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities` render with it in the server's HTML and don't fetch it again in the browser. One visitor's data never enters the store the server shares between requests.

`timeoutMs` limits how long each server read may hold up the page. For this, a proxy now exposes its `basePath`, and stops a read from Core when the request for it is given up. Code that builds its own object of the type `ProxyHandler`, rather than taking it from `createProxyHandler`, needs to add `basePath`.
