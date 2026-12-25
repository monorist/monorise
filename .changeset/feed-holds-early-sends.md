---
"@monorise/react": patch
"monorise": patch
---

An ephemeral send over a feed's connection is no longer dropped before the feed has a socket. Typing right after opening a conversation sent before the feed's first ticket had arrived, and that signal went nowhere. The same happened to a send made after a drop: it went to the socket that had just closed. The feed now sends only over a connected socket. Otherwise, including while a socket is still opening, it holds the message, up to the latest 100, and sends it once a socket is connected, so a socket that never opens loses nothing. Held messages can therefore arrive late, after a reconnect. Held sends are dropped when the feed unmounts.

Also, the feed ignored nothing the socket manager reported before connecting: the manager reports `disconnected` as soon as a handler is added, which the feed took for a drop. Its first connect was counted as a failure and scheduled a retry, and a ticket renewal's socket was dropped as stale, so it never took over, and the old socket was left open. The feed now ignores states reported before it connects.
