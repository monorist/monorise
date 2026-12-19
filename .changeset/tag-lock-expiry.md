---
"@monorise/core": patch
"monorise": patch
---

The tag worker takes a lock that has expired but that DynamoDB hasn't deleted yet. A lock left behind by a crashed or timed-out worker no longer fails every later event for that entity until TTL removes it.

- The lock expires 5 seconds after the worker's Lambda deadline, so a timed-out worker's event finds it free on a later retry. Without a Lambda context it lasts 15 minutes, Lambda's longest timeout.
- `createLock` returns an owner token, and `deleteLock` given that token releases the lock only while that owner holds it.
