---
"@monorise/react": minor
"monorise": minor
---

`useEphemeralSocket` now works over a feed's connection. It used only the shared socket from `initializeWebSocketManager`, while `useEntityFeed` keeps a connection of its own. So an app with a feed had to open a second socket for typing indicators and other ephemeral channels, and that socket's ticket followed a feed too, receiving every feed change twice.

With no shared socket, `useEphemeralSocket` now uses the most recently mounted `useEntityFeed`'s connection. Neither hook is called differently.

- The feed's ticket must grant the channel in `grants.channels`, e.g. `channels: ['typing:*']`.
- `isSubscribed` is `false` until a feed is mounted, whichever mounts first.
- The hook's channels carry over to each new socket the feed opens on renewal or reconnect.
- A message both of a feed's sockets deliver is passed on once.
- With a shared socket, nothing changes.

The hook also now calls the `onMessage` from its latest render, not the one from when it subscribed.
