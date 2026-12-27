---
"@monorise/core": patch
"monorise": patch
---

Two requests that answered 500 now answer as they should, and upsert checks emails as create does.

- **Upsert of a type with no relationships.** `PUT /entity/:entityType/:entityId` refused every entity type without a `mutual` block, answering 500 `INVALID_ENTITY_TYPE` even to a valid body. It now validates and writes the entity's fields, as it does for types with relationships, and answers 400 `API_VALIDATION_ERROR` to an invalid body.
- **Upsert of an email-auth type checks the email.** When an upsert creates an entity of a type with email auth, an email another entity of that type already holds is refused with 400 `EMAIL_EXISTS`, as `POST /entity/:entityType` already does. Before, the upsert created a second holder of the email.
- **Updating a relationship that isn't there.** `PATCH /mutual/:byEntityType/:byEntityId/:entityType/:entityId` on a link that never existed, or was removed, answered 500 `MUTUAL_IS_UNDEFINED`. It now answers `MUTUAL_NOT_FOUND`, as `DELETE` on the same path already does.
