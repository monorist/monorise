---
"@monorise/core": patch
"monorise": patch
---

An upsert (`PUT /entity/:entityType/:entityId`) that sends `$condition` or `$where` now answers `400 API_VALIDATION_ERROR`. An upsert takes no condition, and before, it ignored the key and wrote anyway. To write conditionally, update the entity with `PATCH`.
