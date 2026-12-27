---
"@monorise/core": patch
"monorise": patch
---

Core's WebSocket message handler no longer answers 500 when the sender disconnects before it replies. When a subscribe or unsubscribe ack, or a pong, gets 410 (`GoneException`), the handler now returns as usual instead of throwing and logging "Error handling message: GoneException". It deletes nothing then: `$disconnect` still removes the connection's rows. Any other failure to send a reply still answers 500.
