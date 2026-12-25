---
"@monorise/core": patch
"monorise": patch
---

Core's error logs leave out the values of records and requests.

They keep the IDs, field names, error messages, codes and stack frames that trace a failure, and show every other value as its type, such as `"email": "[string]"`. Set `MONORISE_DEBUG` to log the values, as for mutual traces. `[monorise] EVENT_NOT_SENT` still carries the event's payload, so a lost event can be sent again, but it's now logged once.
