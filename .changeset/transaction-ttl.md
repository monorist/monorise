---
"@monorise/core": patch
"monorise": patch
---

An entity created in a transaction now gets the expiry its type's `ttl.processor` gives it, as a plain create does. Before, a transaction's `createEntity` stored no `expiresAt` on the entity or on its list, unique-value and email rows, so the entity never expired. A transaction's `updateEntity` now recomputes the expiry too, from the stored data merged with the change, as a plain update does. When `processor` returns `undefined`, the stored expiry is left as it is. An adjustment still doesn't call `processor`, on its own or in a transaction.

Entities created in a transaction before this release still have no `expiresAt`, and nothing backfills them. To give one its expiry, update it (any update calls `processor`), or delete it.
