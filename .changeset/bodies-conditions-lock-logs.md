---
"@monorise/core": patch
"monorise": patch
---

Three small Core fixes.

- **A malformed body answers 400, not 500.** Every route that reads a body answers `API_VALIDATION_ERROR` to one that is empty, isn't valid JSON, or isn't a JSON object, as `POST /transaction` did for malformed JSON. The ticket route still takes a request without a body.
- **A condition compares each field with its own value.** Fields whose names overlap, such as `status` with `$eq` and a field called `status_eq`, shared one value, so the write was checked against the wrong one. Field names with a character that DynamoDB placeholders can't carry, such as `due-date`, now work in updates, conditions and `adjustmentConstraints`; they answered 500.
- **A lock conflict's log says whose lock it was.** It keeps the lock row's key and version, which are made of types, an ID and a time.

The placeholders in the expressions that `toUpdate` and `buildConditionExpression` return are now numbered (`#mr_f0`, `#where0`) instead of named after the field. Code that adds to those expressions should read the names and values they return.

If you mount Core's routes with your own `onError`, return `err.getResponse()` for Hono's `HTTPException`: a bad body now arrives as one, from `POST /transaction` too.
