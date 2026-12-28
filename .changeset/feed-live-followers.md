---
"@monorise/core": patch
"monorise": patch
---

The WebSocket broadcaster no longer keeps fanning out changes of a type that no open connection's feed follows any more. A broadcast learned which feeds a change could reach from feed notes, which each connect renews for 2 hours and 5 minutes and nothing removes early. So after an app dropped a type from its tickets' `feedTypes`, every change of that type still read the changed entity's relationships and each related feed's subscriptions for up to 2 hours, with no connection wanting it; on a channel with a few hundred members this backed broadcasts up by 20–36 seconds. A connect now also writes one small follower row per feed type, which its disconnect, closing its subscriber's connections, or a connect refused by such a close removes. A broadcast checks for a follower row before each noted feed type's fan-out, so a dropped type stops costing one once the last connection whose ticket had it closes: within about 30 minutes for clients that renew their tickets. A note that may stand for a connection opened before the upgrade, which has no follower row, is followed without the check until that connection can no longer be open.
