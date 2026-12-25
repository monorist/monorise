---
"@monorise/core": patch
"monorise": patch
---

A relationship event that names an entity which doesn't exist now finishes, instead of retrying into the mutual dead-letter queue and setting off its alarm. The event's other relationships are still made. An entity counts as missing only once a strongly consistent read misses it.

Two things change with this:

- A relationship to an entity that doesn't exist yet is skipped for good. Before, it was made if the entity was created before the event's retries ran out. Create the entity first, or both in one transaction.
- A wrong ID in a relationship field no longer reaches the dead-letter queue. Look for the warning `Skipped relationships of an entity that does not exist` in the mutual processor's logs, which names the missing entity and the relationship field.
