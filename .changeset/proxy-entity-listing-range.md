---
"@monorise/proxy": patch
"monorise": patch
---

An entity listing's operation has `start` and `end` only when Core reads them: both sent, and no search (`query`). Core ignores a lone `start` or `end` and lists from the beginning or to the end, and a search reads every match, but the proxy still described the range. A rule that checked `start` could be passed with `?start=` alone, or with a search, and Core then returned what the rule meant to keep out. Tag listings are unchanged: Core reads either end alone there.
