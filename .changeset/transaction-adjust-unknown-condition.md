---
"@monorise/core": patch
"monorise": patch
---

A transaction's `adjustEntity` refuses a condition the entity doesn't define with `400 INVALID_CONDITION`, as the standalone adjust and a transaction's `updateEntity` already did. When the entity had no `adjustmentConditions`, the transaction dropped the condition and applied the adjustment unchecked, so a check the caller relied on, such as `hasStock`, never ran.

**Behaviour change:** a transaction that sent a condition to such an entity used to succeed, and now fails with `400` and writes nothing. Remove the condition, or define `adjustmentConditions` for the entity.
