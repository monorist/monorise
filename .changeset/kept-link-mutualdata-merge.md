---
"@monorise/base": patch
"monorise": patch
---

The `mutualDataProcessor` JSDoc says exactly what happens to a relationship an update keeps: the result is merged into the stored `mutualData` one level deep, so each top-level key replaces that key's value whole (a nested object isn't merged) and keys left out are kept. A key can't be removed: `null` is stored as `null`, and a key set to `undefined` makes the write fail. No behaviour changes.
