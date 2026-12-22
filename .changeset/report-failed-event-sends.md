---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

An event Core can't send is no longer lost silently.

- **EventBridge entry failures:** EventBridge answers 200 when it doesn't accept an entry, and the SDK doesn't retry that. `publishEvent` now checks each entry and retries one EventBridge didn't accept, twice, with backoff. If the event still isn't sent, `publishEvent` logs `[monorise] EVENT_NOT_SENT` with the event's type and payload, counts it in the `EventsNotSent` CloudWatch metric (namespace `Monorise`, dimension `EventBus`), and throws `EVENT_NOT_SENT`.
- **Requests answer as saved:** when a write is saved but an event that follows it can't be sent, Core's routes (create, update, upsert, adjust, delete, the relationship routes and transactions) still answer success, once every other event has been sent. The lost event is logged and counted. Before, a lost relationship event (`entity-mutual-to-update`, `entity-mutual-to-create`) vanished with no trace, and a lost entity event (`entity-updated`, `entity-created`, …) answered `500 INTERNAL_SERVER_EXCEPTION` for a write that was saved.
- **Alarm:** with `alarms` on, `MonoriseCore` adds a CloudWatch alarm on `EventsNotSent` for its bus, sent to `alarmTopic`.
- **Mutual creates:** a mutual create whose `asEntity` projection couldn't send one of its own events still sends `mutual-created`.
- **Processors** that send events still fail the message when one isn't sent, so the queue retries it. The create-entity processor doesn't retry a `create-entity` event whose entity was saved, since a retry would create the entity again; its lost events are logged.
- **Custom routes** that call `publishEvent` and let `EVENT_NOT_SENT` through answer `500 { code: 'EVENT_NOT_SENT', message, id }`, saying the write was saved.
