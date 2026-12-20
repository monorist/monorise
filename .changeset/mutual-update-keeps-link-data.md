---
"@monorise/core": patch
"@monorise/base": patch
"monorise": patch
---

Updating an entity's relationship field no longer resets the `mutualData` of the relationships it keeps.

- **With a `mutualDataProcessor`:** a kept relationship is passed to it as stored, with its `mutualId`, `data` and current `mutualData`. Before, it got an empty mutual, so a processor couldn't keep anything. A processor that ignores `currentMutual` behaves as before.
- **Without a `mutualDataProcessor`:** kept relationships are left as they are. Before, their `mutualData` was overwritten with `{}`, which also failed for a mutual whose schema requires a field.

New relationships still start from an empty `mutualData`.
