---
"@monorise/core": patch
"monorise": patch
---

A transaction whose `createEntity` claims a unique value another entity holds now fails with `409 UNIQUE_VALUE_EXISTS`, naming the field (`username 'ann' already exists`), as a standalone create does. Before, it failed with `TRANSACTION_FAILED`. In-process callers of `executeTransaction` get a `StandardError` with that code, whose `context` holds the `field` and the `operationIndex`.

A transaction cancelled only because another write met one of its items at the same moment (`TransactionConflict`) wrote nothing and sent no events. It now runs again, reads included, up to twice with jittered backoff. So two identical transactions racing for one unique value end with one committed and the other told `UNIQUE_VALUE_EXISTS`. A conflict that outlasts the retries answers `409 TRANSACTION_CONFLICT` instead of `TRANSACTION_FAILED`. Other failed conditions still answer `409 TRANSACTION_FAILED`.
