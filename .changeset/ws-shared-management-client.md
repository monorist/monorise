---
"@monorise/core": patch
"monorise": patch
---

Core's WebSocket functions no longer break after a few hundred messages. The message handler, the broadcaster and closing a subscriber's connections each created a new API Gateway management client per call and never closed it. Each client keeps its own HTTP agent and sockets, so a long-lived Lambda sandbox ran out after about 170 messages (`getaddrinfo EBUSY`) and failed most messages, typing, presence and other ephemeral messages included, until AWS recycled it. They now share one client per endpoint for the sandbox's life.
