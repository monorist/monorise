---
"@monorise/core": patch
"monorise": patch
---

`adjustEntity` follows the entity's schema, on its own and in a transaction.

- An adjustment of a field the schema doesn't declare, of a field that isn't a number, or by a fraction of an `.int()` field is refused with `400 INVALID_ADJUSTMENT`. A schema with `.passthrough()` still takes undeclared fields.
- An adjustment that would take a field past its `.min()` or `.max()` is refused with `409`, checked atomically with the write. Only the limit it moves towards counts, so a value already outside can be brought back.
- For a union, the result must be within one of its number types, wherever the value was before. `.int()` is checked on the adjustment, not on the value already stored. Other rules, such as `.multipleOf()`, `.refine()` and `finalSchema`, aren't checked.
- Adjusting a field named `zero`, `stampType` or `updatedAt` works. The names clashed with the update's own values, so it changed nothing or failed.

Before, neither was checked. If you adjust a field your entity config doesn't declare, declare it as a `z.number()`.
