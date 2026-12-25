---
"@monorise/proxy": patch
"monorise": patch
---

Proxy rules now see every write a request makes, as Core will make it. A rules table may need a rule for an operation it wasn't asked about before; outside production, the proxy logs the rule to add.

- **Relationship fields with `toMutualIds`,** and values that aren't a list of IDs, are a relationship `create` without an `entityId`, since only Core knows the IDs. Before, no relationship `create` was described.
- **Relationship fields of an `asEntity` entity,** sent in the relationship's `mutualData`, are relationship `create`s too. A relationship field also uses its own `asEntity`, not that of another field to the same type.
- **IDs that aren't strings.** A transaction entry, or a `POST /entity/:type` body, with an `entityId` such as `["o1"]` is refused with 400. Before, its operation had no `entityId`. An update, adjust, delete or relationship entry without one is refused too.
- **Query parameters** are forwarded as the rules read them, so a percent-encoded name can't make Core read another value. A custom route's query string is still forwarded as sent.
- **`$where`** on an update is the operation's `where`, so a rule can refuse it.
