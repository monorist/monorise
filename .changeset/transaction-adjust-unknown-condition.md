---
"@monorise/core": patch
"monorise": patch
---

A transaction's `adjustEntity` refuses a condition the entity doesn't define with `400 INVALID_CONDITION`, as the standalone adjust and a transaction's `updateEntity` already did. When the entity had no `adjustmentConditions`, the transaction dropped the condition and applied the adjustment unchecked, so a check the caller relied on, such as `hasStock`, never ran.
