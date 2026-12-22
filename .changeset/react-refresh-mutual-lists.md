---
"@monorise/react": patch
"monorise": patch
---

Refreshing a mutual list drops a relationship that has gone. `refetch()` and `forceFetch` used to merge the fresh list into the cached one, so a relationship removed elsewhere stayed until the page reloaded. A read from page one now replaces the list, and `listMore()` still adds the next page. A refresh made while `listMore()`, or another read of the list such as `useMutualSocket`'s, is loading waits for it, then reads page one.

A read straight after a change can lag it. So for 30 seconds, a relationship this client added keeps showing, and one it removed stays out, even if the refetch doesn't reflect the change yet. This covers `createMutual`, `deleteMutual`, a transaction's mutual operations, `createEntity` with a relationship field, `deleteEntity` and the local mutual actions. A refresh now also drops a relationship added only locally once those 30 seconds have passed, unless the server has it.
