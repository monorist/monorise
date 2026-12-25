---
"@monorise/core": patch
"@monorise/react": patch
"@monorise/base": patch
"monorise": patch
---

Small fixes.

**Core**
- **Conditions:** a field whose condition clause is `undefined` is now skipped without leaving its attribute name behind. DynamoDB refused that unused name. An operator compared with `undefined` (`{ $eq: undefined }`) is a 400 invalid condition instead of a 500 from the marshaller, and so is a clause with no known operator (a typo such as `$gtt`, `$in`, or an array), which DynamoDB refused as an unused name.
- **Listings:** entity, tag and relationship listings read `limit` the same way: a whole number of zero or more, where 0, like none or an empty value, returns every item. Anything else, or a number above DynamoDB's largest (2³¹−1), is a 400. `limit=0` and `limit=abc` were 500s on the entity and tag listings, and `abc` on the relationship listing.
- **Transactions:**
  - an update or adjust refuses a condition that isn't a condition name or `{ name, args }` (such as `''` or `null`), as the standalone routes do, instead of taking it for none;
  - a failed read-back after the commit is now logged with the entity's type and ID.
- **Updates:** a key set to `undefined` in an update, such as a `mutualDataProcessor` result for a kept link, is left as it is, and the entity returned shows it unchanged. It used to fail the write.
- **Tags:** a tag whose entries have no group can be listed with no group, query or range. It answered `INVALID_QUERY`.

**Base**
- Condition comparison operators (`$gt`, `$lt`, `$gte`, `$lte`) take strings, such as ISO times, as well as numbers.

**React**
- **`updateLocalEntity`** merges into the entity's data instead of replacing it, so a partial update keeps the other fields.
- **Missing cache slice:** local and write actions no longer throw when the entity type has no cache slice yet: before `config()`, for a type the config doesn't name, or after an app empties `state.entity`.
- **Mutation hooks:** a hook given its own `requestKey` reports that key's loading and error state, so two hooks for one record don't share an error. That key is also the request's deduplication key, as it was: concurrent calls with the same key share one request, so give each submission its own key when each must be sent.
- **`useTaggedEntities`** reads again when only `customUrl` changes. A list read through another URL gets its own cache entry, and `updateLocalTaggedEntity` and `deleteLocalTaggedEntity` reach it as well as the default URL's.
- **`useEntityByUniqueField`** shows the entity for a type with no cache slice yet.
