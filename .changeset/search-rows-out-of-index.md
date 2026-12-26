---
"@monorise/base": minor
"@monorise/cli": minor
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

Search rows no longer use the replication index. The replicator already finds them by an entity's words, so they're left out, which saves an index write for each word when it's indexed, and another when it's removed.

- **Changing a search config:** the rebuild on deploy now ends by going through the type's search rows and deleting those that shouldn't be there: of words the new config doesn't index, and of deleted entities. It reads every search row and its entity, and first waits 90 seconds for older functions to finish, so it takes longer than before. Queries scan every entity until it's done, as they already did.
- **Removing `search` from an entity, or the entity itself:** the next deploy deletes its search rows. They used to stay.
- **The reindex function is now always deployed**, also when no entity uses `search`, so it can delete the rows of those that did. It costs nothing while idle, and has an alarm only when an entity uses `search`.
- **A future change to how text is split into words** rebuilds every index on the next deploy.

### Upgrading

- **Rebuild the search index after the replicator loses a change.** That's after its dead-letter queue alarm, or after anything that recreates the table's stream or the replicator's subscription. A search row left by a lost change used to be corrected by the entity's next change, and removed with the entity. Now search can return it, with old data or for a deleted entity, until a rebuild:

  ```bash
  aws lambda invoke --function-name <app>-<stage>-<id>-search-reindex \
    --payload '{"action":"start","force":true}' --cli-binary-format raw-in-base64-out /dev/null
  ```

- **Upgrade the CLI, Core and SST together.** Without the new CLI, there's no reindex function when no entity uses `search`.
- **Rows written before the upgrade** stay in the index until they're deleted, which is harmless.
- **`SearchRepository.existingWords` is removed.** Nothing replaces it. To list an entity's words, use `indexedWords` on its data.
