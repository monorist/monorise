---
"@monorise/core": patch
"monorise": patch
---

The WebSocket feed fan-out no longer counts deleted relationships. Deleting a relationship gives its record an `expiresAt`, and DynamoDB's TTL removes the row up to about 48 hours later. The relationship lists and `getMutual` already leave such a record out, but `queryMutualConnectionsOfType` didn't. So everyone who had left a channel stayed a broadcast candidate, and kept receiving its changes if connected, until the row was removed. It also slowed every broadcast on a busy relationship. That query, and `queryMutualConnections`, now apply the same filter as the lists.
