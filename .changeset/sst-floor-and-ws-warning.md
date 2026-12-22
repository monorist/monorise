---
"@monorise/sst": minor
"monorise": minor
---

`@monorise/sst` needs SST 4.17.1 or later, and warns at deploy when WebSocket is on without `entityTypes`.

- **SST 4.17.1 or later (peer dependency `^4.17.1`, was `^4.7.3`).** Turning WebSocket on makes SST set API Gateway's account-wide CloudWatch role when the region has none. Before SST 4.17.1, the stage that set it unset it again on its next deploy or removal, breaking logging for every REST and WebSocket API in that region of the account. From 4.17.1 the setting is kept. Upgrade SST before upgrading. If a stage set the role on an earlier SST, check the setting after its first deploy on 4.17.1 or later.
- **A deploy warning without `webSocket.entityTypes`.** Without it, every write in the table invokes the broadcast function and every entity type is broadcast. `sst deploy` now prints a warning naming the component. Nothing else changes, and an empty list is still refused.
