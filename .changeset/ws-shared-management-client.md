---
"@monorise/core": patch
"monorise": patch
---

Core's WebSocket message handler no longer breaks after about 170 messages. It, the broadcaster, and closing a subscriber's connections (from the API) each created a new API Gateway management client per call and never closed it. Each client keeps its own HTTP agent and sockets, so a long-lived Lambda sandbox ran out after about 170 messages (`getaddrinfo EBUSY`) and failed most messages, typing, presence and other ephemeral messages included, until AWS recycled it. They now share one client per endpoint for the sandbox's life.
