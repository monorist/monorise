---
"@monorise/core": patch
"monorise": patch
---

Core's error logs no longer show an underlying error as `{}` or without its message. This affected errors kept in another error's `context`, and the processors' logs with `MONORISE_DEBUG` set. Both now include its name, message, first stack frames and causes. A failed replication or relationship event logs its context once instead of twice. Values that may be a user's data are still left out unless `MONORISE_DEBUG` is set.
