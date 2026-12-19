---
"@monorise/core": patch
"monorise": patch
---

The dev pre-releases now include main's core 4.11.1 unique field fixes:

- Upserting an existing entity checks a changed unique value for conflicts and moves its claim to the new value. A clash answers `409`, as on create and update.
- Changing an entity's unique value no longer releases a claim that another entity owns.
- An update or upsert that sends a unique field reads the entity strongly consistently.
- A create that clashes on a unique value names the right field when another unique field is missing from the payload.
