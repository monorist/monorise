---
"@monorise/core": patch
"monorise": patch
---

Updating an entity to give a unique field its first value, or a value where it held null, no longer deletes a row keyed `UNIQUE#<field>#undefined` or `UNIQUE#<field>#null`. No such row exists, but each such update paid a write for it, and every one of them for an entity type wrote that same key. That made a hot partition, and two unrelated updates at the same moment could cancel each other (`TransactionConflict`), costing retries or a `TRANSACTION_CONFLICT` error. An update now releases the old value only when it is a string, as deleting an entity already does. The new value is claimed as before, and changing an existing value still releases the old one.
