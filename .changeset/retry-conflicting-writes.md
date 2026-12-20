---
"@monorise/core": patch
"monorise": patch
---

A create or update that meets another write to the same item at the same moment is now run again, up to twice with a short jittered backoff, before Core answers `409 TRANSACTION_CONFLICT`. DynamoDB cancels such a write (`TransactionConflict`), so it wrote nothing, and running it again, reads included, is safe. This covers creates and updates that move unique values, and plain updates that meet a transaction in progress (`TransactionConflictException`). A plain update still meeting one after the retries now also answers `409 TRANSACTION_CONFLICT`, where it used to surface as an unhandled error. A failed condition or a taken unique value is still reported at once.
