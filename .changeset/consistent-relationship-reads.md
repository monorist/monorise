---
"@monorise/core": minor
"@monorise/proxy": minor
"monorise": minor
---

Relationship reads can read the latest write, as entity gets can.

- `GET /mutual/:by/:byId/:type/:id?latest=true` and `GET /mutual/:by/:byId/:type?latest=true` read strongly consistently, at twice the read capacity. A chain query with `?latest=true` reads every hop so. Use it for a check made right after a link was created, or a route that writes per-link values back from a list.
- `MutualRepository.listEntitiesByEntity` takes `consistentRead`, as `getMutual` already did.
- The mutual processor now lists a record's current links strongly consistently. It writes each kept link back with what the `mutualDataProcessor` makes of its stored copy, and an eventually consistent list could return a copy from before a direct `PATCH /mutual` made just before the field update, undoing it. This doubles that one query's read cost.
- The proxy marks such a relationship `read` with `latest: true`, so a rule can see or limit it.
