---
"@monorise/core": patch
"monorise": patch
---

Bad input that an app's own code refuses with another version of zod than Core's now answers `400 API_VALIDATION_ERROR` with the fields refused, when creating, updating or upserting an entity, creating or updating a mutual, and in a transaction. Before, it answered 500 for `zod/v4-mini` and `zod/v4/core`, and, when upserting an entity or creating or updating a mutual, for any zod but Core's own.
