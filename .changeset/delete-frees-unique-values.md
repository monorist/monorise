---
"@monorise/core": patch
"monorise": patch
---

Deleting an entity frees its unique values at once. `DELETE /entity/...` and a transaction's `deleteEntity` now delete the entity's `UNIQUE#` rows in the same transaction, so creating another entity with the same unique value straight after the delete succeeds. Before, the rows were removed later by replication, so that create failed with `UNIQUE_VALUE_EXISTS`.

- A row is deleted only while the entity owns it. A delete of a type with unique fields reads the entity strongly consistently first.
- If another request writes one of those rows at the same moment, `DELETE /entity/...` answers `409 TRANSACTION_CONFLICT`, as creates and updates do. Retrying is safe.
- Replication's clean-up after a delete now removes a replica only while it still belongs to the deleted item. Its index can lag, and the freed unique row may already belong to another entity.
- A single transaction that deletes an entity and creates another with the same unique value now fails as two writes to one item (`400 TRANSACTION_VALIDATION_ERROR`). Before, it failed as `409 TRANSACTION_FAILED`. Split it into two calls. A transaction's `deleteEntity` uses one more item per unique value the entity holds.
