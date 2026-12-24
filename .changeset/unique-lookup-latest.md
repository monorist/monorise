---
"@monorise/core": minor
"@monorise/proxy": minor
"monorise": minor
---

A lookup by unique field can read the latest write. `GET /entity/:type/unique/:field/:value` reads the unique value's row, whose copy of the entity replication updates after each write, so a lookup right after an update returned the old data. With `?latest=true` it reads the row strongly consistently, then the entity the row points to, also strongly consistently: about four times the read capacity of a plain lookup. `EntityRepository.getEntityByUniqueField` takes `consistentRead` for the same. If the entity no longer holds the value (it moved between the two reads), the lookup answers 404. The proxy marks such a get with `latest: true`.
