---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

An upsert (`PUT /entity/:entityType/:entityId`) now validates, stores and tags an entity as create and update do.

- **Tags.** An upsert sends only `entity-upserted`, and the tag processor didn't take it, so an upserted entity's tags were never written or moved. The tag processor's rule now takes `entity-upserted` too, and the event carries `hasTags`, so the rule skips it for types without tags, as it does `entity-created` and `entity-updated`. Upsert still sends no `entity-created` or `entity-updated`, so your own rules on those see no new events. Deploy to update the rule.
- **`effect`.** The body is now checked against the type's merged schema, `effect` included, as a create's is. That applies whether the upsert creates the entity or overwrites it. On an overwrite, a relationship that `createMutualSchema` requires is still not required. A body the `effect` refuses answers `400 API_VALIDATION_ERROR`, and nothing is written.
- **Fields only `baseSchema` names.** For a type with a `createSchema`, an upsert dropped the fields that only `baseSchema` names, so they were never stored, though `PATCH` stores them. It now keeps them, validated by `baseSchema`, both when it creates the entity and when it overwrites it. A field no schema names is still dropped.
