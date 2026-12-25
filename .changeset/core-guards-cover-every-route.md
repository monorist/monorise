---
"@monorise/core": patch
"monorise": patch
---

Core checks the entity type on every route, and a scoped API key on every relationship a write makes.

- **Entity types.** Every route that names an entity type answers 404 to one the project doesn't define. Before, only listings and creates did, so a route by ID could reach the table's internal items. Tag listings, WebSocket tickets, the hops of a `chainEntityQuery` and `?asEntity=` are checked too.
- **Relationship fields of an `asEntity` entity.** When creating a relationship also creates an entity, and the `mutualData` sets that entity's own relationship fields, the key now needs create on those relationships. Without it, the request answers 403, or 404 if the policy doesn't list the related type.
- **Two fields to the same type.** A relationship field is checked against its own `asEntity`, not that of another field to the same entity type.
- **Hidden types.** `?asEntity=` naming a type the key's policy doesn't list answers 404, as an undefined type does, instead of a 403 that confirmed it exists. That holds for a policy with a `'*'` entry too, on every route and in transactions, and a 403 no longer names a hidden type.

`full` keys, and policies that grant every relationship of the types they write, are affected only by the 404s.
