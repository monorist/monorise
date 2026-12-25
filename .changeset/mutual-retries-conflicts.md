---
"@monorise/core": patch
"monorise": patch
---

An update of a relationship field no longer loses a relationship when another write touches it at the same moment. DynamoDB cancels one of the two writes, and the mutual processor took that for an out-of-date update: it reported success, and the relationship was never added or removed. The update is now retried, as it is after throttling, and goes to the dead-letter queue if it keeps failing. Updates that really are out of date are still skipped.
