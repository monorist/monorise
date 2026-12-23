---
"@monorise/react": patch
"monorise": patch
---

`useEntityFeed` no longer re-reads every list it follows on each ticket renewal. It renews its ticket about every 28 minutes by opening a new socket, and since the feed catch-up change every connect refilled each loaded list the feed follows, so every open client re-read all of them every renewal, though nothing was missed. A renewal now opens the new socket before closing the old one. The old one keeps delivering until the new one opens, so no broadcast falls between them, and neither the refill nor `onConnected` runs.

- If the old socket drops before the new one opens, the hook refills as after any reconnect, and calls `onConnected` with `isReconnect: true`.
- If the new socket doesn't open, the old one keeps delivering, `isConnected` stays `true`, and the hook tries again a minute later.
- The first connect and real reconnects refill as before.
