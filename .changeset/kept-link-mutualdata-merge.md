---
"@monorise/base": patch
"monorise": patch
---

The `mutualDataProcessor` JSDoc says exactly what happens to its result. With a `mutualDataSchema` (every `createMutualConfig` has one), the result is parsed first: undeclared keys are dropped, defaults filled in, and a value the schema refuses fails the update on every retry, until the event reaches the dead-letter queue. A new relationship gets the parsed result as its whole `mutualData`. A relationship an update keeps has it merged one level deep: each top-level key replaces that key's value whole, and a key left out is kept if the schema lets it be left out with no default. A key can't be removed: `null` is stored where allowed, and `undefined` fails the update unless the schema drops or defaults it. No behaviour changes.
