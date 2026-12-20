---
"@monorise/core": patch
"monorise": patch
---

An event Core can't send is no longer lost silently.

- **EventBridge entry failures:** EventBridge answers 200 when it doesn't accept an entry, and the SDK doesn't retry that. `publishEvent` now checks each entry and retries one EventBridge didn't accept, twice, with backoff. If the event still isn't sent, `publishEvent` logs `[monorise] EVENT_NOT_SENT` with the event's type and payload, and throws `EVENT_NOT_SENT`.
- **Relationship events now fail the request:** an update, upsert or create whose relationship event (`entity-mutual-to-update`, `entity-mutual-to-create`) wasn't sent answered as if it had been, and its relationships never changed. It now sends its other events, then answers `500 EVENT_NOT_SENT`, as a lost `entity-updated`, `entity-created` or `entity-upserted` already failed the request. The write is saved. Sending the update or upsert again sends its events again.
- **Mutual creates:** a mutual create whose `asEntity` projection couldn't send one of its own relationship events still sends `mutual-created`, then answers `500 EVENT_NOT_SENT` the same way.
- **Create-entity processor:** a `create-entity` event whose entity was saved but whose events weren't sent is no longer retried, since a retry would create the entity again. The lost events are logged.
- **Transactions are unchanged:** a transaction whose events weren't sent still answers 200, since it can't be sent again safely. Its lost events are retried and logged.
- **Error code change:** a request that fails because an event wasn't sent now answers `{ code: 'EVENT_NOT_SENT', message, id }` instead of `INTERNAL_SERVER_EXCEPTION`. The status is still 500.
