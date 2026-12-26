---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

Search rows no longer use the replication index. The replicator already finds them by an entity's words, so they're left out, which saves an index write for each word when it's indexed, and another when it's removed. Rows written before the upgrade stay in the index until they're deleted, which is harmless.

- **Changing a search config:** the rebuild on deploy now ends by going through the type's search rows and deleting those that shouldn't be there: of words the new config doesn't index, and of deleted entities. It reads every search row and its entity, so it takes longer than before. Queries scan every entity until it's done, as they already did.
- **The rebuild starts after the replicator is updated**, so an older replicator can't write rows by the previous config behind it.
- **Removing `search` from an entity:** the next deploy deletes its search rows. They used to stay.
- **Removing `search` from every entity** also removes the function that would delete them, so the rows stay, and no longer go when their entity is deleted. Delete the items under `PK = SEARCH#<entityType>` yourself.

`SearchRepository.existingWords` is gone.
