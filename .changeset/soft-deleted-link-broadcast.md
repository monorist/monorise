---
"@monorise/core": patch
"@monorise/react": patch
"monorise": patch
---

A deleted relationship no longer comes back in live clients.

- **Core:** deleting a relationship gives its record an `expiresAt` (DynamoDB removes it later), which the stream reports as a change, so the WebSocket broadcast sent it as `mutual.updated` with the record's data. It now sends a change that leaves a relationship record expiring as `mutual.deleted` with no data, as Core's reads already treat such a record as gone. A link revived from a delete is sent as `mutual.created`. The record's later removal still sends `mutual.deleted`, which changes nothing.
- **React:** `useEntityFeed` and `useMutualSocket` stored any `mutual.created` or `mutual.updated` that had data, so about a second after `deleteMutual` the link was back in the store until the next refetch. They now take a link whose data carries `expiresAt` as deleted, which also covers servers from before this change.
- **Behaviour change:** code listening to raw WebSocket messages sees a deleted relationship as `mutual.deleted` rather than `mutual.updated`.
