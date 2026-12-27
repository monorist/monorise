---
"@monorise/core": patch
"monorise": patch
---

A WebSocket connection no longer loses its live updates when a broadcast reaches it while it's still opening. API Gateway opens a connection only once its `$connect` handler returns, and a broadcast that picked the connection in between got 410, as for a connection that's gone. The broadcaster then deleted the connection's subscription, so the socket opened with no feed: ephemeral messages still arrived, but record updates never did, until it reconnected. Under load this hit about 3% of new connections. A 410 within 30 seconds of a subscription being written no longer deletes it; a connection that really never opened has its subscription removed by a later 410, and its other rows by their expiry.
