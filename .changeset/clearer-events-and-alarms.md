---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

- **`entity-deleted` events carry the entity's last `data`**, so a consumer can tell, say, which parent a deleted record belonged to. It's the whole entity, as in `entity-created`. WebSocket messages don't carry it. A `deleteEntity` in a transaction now always reads the entity first. There, and for types with unique fields, a change made between that read and the delete can be missing from the data.
- **Alarms say when they clear.** Every alarm of Core and `QFunction` now notifies the alarm topic on returning to OK too. For the alarms that count failures, OK means no new ones, not that the failed work was redone. A dead-letter queue's alarm keeps its state while SQS reports nothing. **On the first deploy after upgrading**, each alarm that had no data, typical of an unused dead-letter queue's, can send one OK, then or when its first data arrives.
- **A relationship made through the API or a transaction whose entity was deleted while it was being linked** is removed at once, and no longer announced as created: no `MUTUAL_CREATED` event, and no events for its `asEntity` entity.
- **`mutualRepository.listEntitiesByEntity` takes `ExpressionAttributeNames`**, so its `ProjectionExpression` can name fields under `data`.
