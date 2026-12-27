---
"@monorise/core": minor
"@monorise/react": minor
"monorise": minor
---

A taken unique value names its field in a new `details` object, so a client can mark the field without reading the message.

- Core: `409 UNIQUE_VALUE_EXISTS` answers `details: { field }` on create, update and upsert. In a transaction it answers `details: { field, operationIndex }`. `code`, `message` and the top-level `operationIndex` are unchanged, so a client that ignores `details` sees no change.
- `details` names the field, never its value. Errors without details answer as before, with no `details` key.
- `StandardError` takes an optional, typed `details` (`StandardErrorDetails`) as its fifth constructor argument and includes it in `toJSON()`. In-process callers can read `err.details.field` instead of parsing `err.context`.
- React: `RequestError` and a hook's `error` (`ApplicationRequestError`) expose the response's `details` when it has them, typed as `RequestErrorDetails`, which is exported. A validation error's `details` (zod's `formErrors` and `fieldErrors`) is exposed the same way. `data` still holds the whole body.
