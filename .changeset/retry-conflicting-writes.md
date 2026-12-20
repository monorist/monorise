---
"@monorise/core": patch
"monorise": patch
---

A create or update that meets another write to the same item at the same moment is now run again, up to twice with a short jittered backoff, before Core answers `409 TRANSACTION_CONFLICT`. DynamoDB cancels such a write (`TransactionConflict`), so it wrote nothing, and running it again, reads included, is safe. This covers creates and updates that move unique values, and plain updates that meet a transaction in progress. A failed condition or a taken unique value is still reported at once.
