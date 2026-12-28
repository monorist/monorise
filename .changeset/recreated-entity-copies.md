---
"@monorise/core": patch
"monorise": patch
---

An entity deleted and then created again under the same id keeps its copies. The replication processor can clean up after the delete late, when it retries the delete's record, or the record of an earlier change in the same batch. It used to delete the new entity's list, unique-value, email, search, tag and relationship rows as well, so a unique value could be taken twice. It now reads the entity under the id with one strongly consistent read per deleted entity, and when there is one, deletes only rows created before it. A tag's row under its entity now carries the `createdAt` that tells them apart.

The tag and relationship processors no longer take rows the deleted entity left as the new entity's. A tag row keeps the `createdAt` of the entity it was written for, and a relationship's rows now keep the `createdAt` of both its entities. A row whose value differs from the entity's counts as absent, so a tag or link the entity still has is written again. A link written again replaces the deleted entity's relationship, and that relationship's own item is deleted in the same transaction. The tag processor now reads an entity's tag rows strongly consistently. Rows written before this release have no such value and count as the entity's, as before, so they are never rewritten. The trade-off: if an entity is deleted while it still has such rows and is created again under its id, those rows aren't protected.

A unique-value row written by an update now matches the entity once replication catches up, even when another write committed while the update ran. Before, the row could keep the entity as it was before that write, at the same `updatedAt`, so a field the other write set to `null` was missing from it. Replication now rewrites the row of each value an update brought, which costs one write per changed unique value.
