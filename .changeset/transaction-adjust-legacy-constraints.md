---
"@monorise/core": patch
"monorise": patch
---

A transaction's `adjustEntity` now applies the deprecated `adjustmentConstraints`, as the standalone adjust does. It ignored them: an adjust of `{ stock: -5 }` on stock 0 with constraint `min: 0` was refused standalone (409), but succeeded inside a transaction and left stock at -5. Both paths now share one resolver, so they refuse the same adjustments. The resolver also no longer sends an attribute name that no condition uses. Adjusting a field that has only a `min` upward, alongside a checked field, made DynamoDB refuse the request, and the standalone adjust answered 500.
