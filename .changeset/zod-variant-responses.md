---
"@monorise/core": patch
"monorise": patch
---

Bad input that an app's own code refuses with another version of zod than Core's now answers `400 API_VALIDATION_ERROR` with the fields refused, when writing an entity or a mutual and in a transaction. Before, it answered 500 for `zod/v4-mini` and `zod/v4/core`, and, when upserting an entity or creating or updating a mutual, for any zod but Core's own.

- Adjusting an entity now answers 400 for any zod error, Core's own version included, as an adjustment in a transaction already did. One can come from an adjustment condition.
- A refused field named `constructor`, `toString`, `hasOwnProperty` or `__proto__` now answers 400 too, instead of 500.
