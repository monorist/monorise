---
"@monorise/core": patch
"monorise": patch
---

The tag worker takes a lock that has expired but that DynamoDB hasn't deleted yet. A lock left behind by a crashed or timed-out worker no longer fails every later event for that entity until TTL removes it. The lock now expires 5 seconds after the worker's Lambda deadline instead of after a fixed minute, so the retry of a timed-out worker's event finds it free.
