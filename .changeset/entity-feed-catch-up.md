---
"@monorise/react": minor
"@monorise/core": patch
"@monorise/proxy": patch
"monorise": minor
---

`useEntityFeed` catches up on what it missed, and says when it stops reconnecting.

- **Refills on every connect, the first included.** The server doesn't replay broadcasts. A change made while the ticket was fetched, just after a page loaded its lists, used to stay missing until a reload, because the feed refilled only after a reconnect. It now refills on the first connect too.
- **Refills every list it updates.** It used to refill only lists keyed by its own entity. It now refills every loaded relationship list keyed by its entity or listing a type its ticket follows, such as a channel's messages for a feed that follows messages. Each refill is the same read as `useMutuals`' `refetch`, so links changed here a moment ago are kept.
- **`onConnected({ isReconnect })`** runs on each connect, to refetch anything else the feed updates. New `refetchMutuals(byEntityType, entityType, byEntityId)` reads a relationship list again outside a component.
- **Reconnects, then says when it stops.** A connection that never opened, or dropped soon after opening, got no retries. A ticket route that failed for about 7 seconds ended in `TICKET_FAILED` with no further tries. And a feed that stopped retrying set no error, so `isConnected` stayed false with no explanation. Now any failed attempt (the ticket route, a drop, a socket that never opened) is retried after 2, 4, 8, 16 and 32 seconds, and the count starts again once a connection stays up for 5 seconds. After five failures in a row it sets `error.code` to `'RECONNECT_GAVE_UP'`, with the last failure in the message. The new `reconnect()` tries again from a fresh count. `'TICKET_UNAUTHORIZED'` still stops at once.
- **Behaviour change:** the feed no longer sets `'TICKET_FAILED'`. It retries, then sets `'RECONNECT_GAVE_UP'`. A failed ticket renewal while the socket is still open no longer sets `isConnected` to false: the socket keeps delivering, and the hook renews again a minute later.
- **One connection per ticket refresh.** Replacing a connection with a fresh ticket no longer schedules a second reconnect.
- **Core and proxy:** the ticket response includes `feedTypes`, the types the feed follows as given or resolved.
- **Docs:** websocket.md describes which changes reach a feed: a record's own changes reach feeds of that record or of records linked to it, and everything else arrives through the copy on a link. It also says broadcasts aren't ordered across records, even ones from one transaction.
