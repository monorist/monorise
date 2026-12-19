---
"@monorise/core": patch
"monorise": patch
---

Fix three unique field bugs:

- Upserting an existing entity now checks a changed unique value for
  conflicts and moves its claim to the new value. It used to skip the check
  and leave the old value claimed. A conflict on upsert now returns 400
  instead of 500.
- Changing an entity's unique value no longer releases a claim that another
  entity owns. An entity that had the value before the field was made unique
  used to delete the other entity's claim when it changed its value.
- An update or upsert that sends a unique field now reads the entity
  strongly consistently. A stale read right after another change could
  release the wrong value and leave the real one claimed for good, and an
  upsert right after a create could fail on the entity's own value.
- A create that clashes on a unique value now names the right field when
  another unique field is missing from the payload.
