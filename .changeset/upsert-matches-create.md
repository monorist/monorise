---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

An upsert (`PUT /entity/:entityType/:entityId`) now validates, stores and tags an entity as create and update do.

- **Tags.** An upsert sends only `entity-upserted`, and the tag processor didn't take it, so an upserted entity's tags were never written or moved. The tag processor's rule now takes `entity-upserted` too, and the event carries `hasTags`, so the rule skips it for types without tags, as it does `entity-created` and `entity-updated`. Upsert still sends no `entity-created` or `entity-updated`, so your own rules on those see no new events. Deploy to update the rule. Nothing backfills tags: an entity last written by an upsert before the deploy has no tags until its next write.
- **`effect`.** The body is now checked against the type's merged schema, `effect` included, as a create's is. That applies whether the upsert creates the entity or overwrites it. On an overwrite, a relationship that `createMutualSchema` requires is still not required. A body the `effect` refuses answers `400 API_VALIDATION_ERROR`, and nothing is written. So does a body the `effect` throws on, such as an overwrite that leaves out a relationship the `effect` reads without checking it's there: write the check to allow the field to be missing.
- **Fields only `baseSchema` names.** For a type with a `createSchema`, an upsert dropped the fields that only `baseSchema` names, so they were never stored, though `PATCH` stores them. It now keeps them, both when it creates the entity and when it overwrites it. As in `PATCH`, one the body leaves out keeps its stored value: its `.default()` isn't written. A field no schema names is still dropped.

Changes to what an upsert accepts, each matching what create already enforces:

- An invalid value in a field only `baseSchema` names now refuses the whole upsert with `400 API_VALIDATION_ERROR`. Before, the field was dropped and the rest written.
- If `baseSchema` isn't `.partial()`, the fields it requires that `createSchema` leaves out are now required on every upsert, overwrites included.
