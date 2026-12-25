---
"@monorise/core": minor
"@monorise/proxy": minor
"monorise": minor
---

A WebSocket ticket can name an API key policy, and its connection receives only what that policy can read.

Live updates carry every field of a record, even those a policy hides over HTTP. Pass `policy` to `generateWebSocketTicket` to leave out the fields, entity types and relationships the policy can't read. Without `feedTypes`, such a feed also follows only the types it can read. `generateWebSocketTicket` throws if Core doesn't apply the policy, so deploy this version of Core before you pass one. Tickets without a `policy` work as before.
