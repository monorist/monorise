---
"@monorise/core": patch
"monorise": patch
---

Transaction results for `updateEntity`, `adjustEntity` and `updateMutual` now read the committed item strongly consistently, so they no longer return the values from before the commit. `mutualService.getMutual` accepts `consistentRead`.
