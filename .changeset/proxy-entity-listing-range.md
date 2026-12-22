---
"@monorise/proxy": patch
"monorise": patch
---

An entity listing's operation has `start` and `end` only when Core reads them: both non-empty, and no search (`query`). Core ignores a lone `start` or `end` and lists as if neither were sent, and a search reads every match, but the proxy still described the range. A rule that checked `start` could be passed with a lone `start` (`?start=2026-01`), or with a search, and Core then returned what the rule meant to keep out. Tag listings are unchanged: Core reads either end alone there.
