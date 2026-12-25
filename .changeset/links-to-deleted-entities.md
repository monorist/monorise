---
"@monorise/core": patch
"monorise": patch
---

A relationship event that names an entity which no longer exists now finishes, instead of retrying into the mutual dead-letter queue and setting off its alarm. The event's other relationships are still made, and the skipped one is logged as a warning. An entity counts as gone only once a strongly consistent read misses it.
