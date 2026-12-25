---
"@monorise/core": patch
"monorise": patch
---

API key policies now check the same request the route acts on.

- **Query parameters.** The route guards and the controllers read a parameter whose name is percent-encoded in different ways, so a scoped key's check could look at a different `query`, `chainEntityQuery` or `asEntity` than the one that ran. Both now read the first parameter whose decoded name matches.
- **Transaction types and IDs.** An `entityType`, `byEntityType` or `entityId` that isn't a string, such as `["order"]`, is refused with 400 `INVALID_ENTITY_TYPE` or `TRANSACTION_INVALID_OPERATION`. So is an update, adjust or delete without an `entityId`. `POST /entity/:type` answers 400 `API_VALIDATION_ERROR` to an `entityId` that isn't a string.

Requests that spell parameter names plainly and send string IDs, as `monorise/react` does, are unchanged.
