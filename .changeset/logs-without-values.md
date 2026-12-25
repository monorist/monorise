---
"@monorise/core": patch
"monorise": patch
---

Core's error logs leave out the values of records and requests.

They keep the IDs, field names, error messages, codes and stack frames that trace a failure, and show every other value as its type, such as `"email": "[string]"`. A failed request is logged by its route, such as `/core/entity/user/unique/email/:uniqueFieldValue`, and a unique clash without the value. A failed stream record is logged with its keys, except where a key is itself a value, as `UNIQUE#email#...` is. Set `MONORISE_DEBUG` to log the values, as for mutual traces. `[monorise] EVENT_NOT_SENT` still carries the event's payload, so a lost event can be sent again, but it's now logged once.
