---
"@monorise/proxy": patch
"monorise": patch
---

Proxy rules see the whole page a listing reads. They can now cap `limit` and check a tag listing's `query`.

- A tag listing carries its `query`, `limit` and `lastKey`. An entity listing and a relationship listing carry `limit` and `lastKey`.
- `limit` is the number Core reads. A value that isn't a number comes through as `NaN`.
- Without a `limit`, Core returns every match. A `limit` of `0` caps nothing, so it's absent too. A search (`query` on `GET /entity/:type`) and a chain query are read in full, so they carry no `limit` or `lastKey`. A search's `query` is trimmed, as Core trims it: a blank one isn't a search to Core, so it's absent and the listing carries its page. A tag listing's `query` is left out when it sends `start` or `end`, since Core then ignores it.
- Rules can't decode `lastKey`, and don't need to: DynamoDB refuses a `lastKey` from another tag, group, range, `byEntityId` or entity type. New Core tests check this against LocalStack.
