---
"@monorise/react": patch
"monorise": patch
---

An ephemeral send over a feed's connection is no longer dropped before the feed has a socket. Typing right after opening a conversation sent before the feed's first ticket had arrived, and that signal went nowhere. The same happened to a send made after a drop: it went to the socket that had just closed. The feed now sends to its socket only while that socket is open or opening (which queues until open). Otherwise it holds the message, up to the latest 100, and the next socket it opens sends it once open. Held sends are dropped when the feed unmounts.
