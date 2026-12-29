---
"@monorise/base": minor
"@monorise/cli": patch
"monorise": minor
---

`mutual()` takes a `max`: the most mutuals the field takes, checked on create, update, upsert and in transactions, as `min` is. It can't be set with `one`, and a `min` above `max` is refused when the config loads.

The v2 codemod turns `.max()`, `.length()` and `.nonempty()` on a mutual field's list into `min` and `max`. It also marks the checks a mutual field can't have, such as a pattern for its IDs, and limits that differed between a create and an update. It used to drop some of these without saying so.
