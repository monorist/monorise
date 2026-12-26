---
"@monorise/core": minor
"@monorise/sst": minor
"monorise": minor
---

- **`entity-deleted` events carry the entity's last `data`**, so a consumer can tell, say, which parent a deleted record belonged to. It's the whole entity, as in `entity-created`. WebSocket messages don't carry it. A `deleteEntity` in a transaction now always reads the entity first.
- **Alarms say when they clear.** Every alarm of Core and `QFunction` now notifies the alarm topic on returning to OK too. A new alarm also sends one OK when it first gets going. An alarm whose metric pauses, such as an idle queue's, now counts as OK.
- **A relationship whose entity was deleted while it was being linked** is removed at once, and no longer announced as created: no `MUTUAL_CREATED` event, and no events for its `asEntity` entity.
- **`mutualRepository.listEntitiesByEntity` takes `ExpressionAttributeNames`**, so its `ProjectionExpression` can name fields under `data`.
