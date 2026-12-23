---
"@monorise/react": minor
"monorise": minor
---

A hook's `error` now carries the server's own `code` and `message`, as the `RequestError` that `mutate()` resolves with does. The error store kept `{ code: statusText, status, message: body }`, so `error.code` was the HTTP status text (`'Conflict'`), and `error.message` was the whole response body, an object, though it's typed as a string. Now:

- `code` is the body's `code` (e.g. `'UNIQUE_VALUE_EXISTS'`), or the status text when the body has none;
- `message` is the body's `message`, the body itself when it's text, or the status text;
- the new `data` holds the whole body.

**Behaviour change:** code comparing a hook's `error.code` with status texts such as `'Conflict'` must compare with the server's codes instead (or check `error.status`), and code reading fields of `error.message` should read `error.data`.
