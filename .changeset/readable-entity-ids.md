---
"@monorise/core": patch
"monorise": patch
---

A create refuses an `entityId` that no route could read. An ID with a `/`, for example, could be created, but once deployed every request for it answered 404, and one with a `?` or `#` read another entity.

`POST /entity/:entityType`, an upsert that creates and a transaction's `createEntity` now answer `400 INVALID_ENTITY_ID` to an ID that contains `/`, `\`, `?`, `#`, `%` or a control character, ends in a space, or is `.` or `..`. In-process callers get a `StandardError` with that code.

**Upgrading:** if your app builds IDs from other values, such as URLs or file paths, encode them without these characters, for example with base64url. Entities that already have such an ID aren't changed, and in-process code can still read, update and delete them.
