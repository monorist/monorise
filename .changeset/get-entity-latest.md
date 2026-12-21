---
"@monorise/core": minor
"@monorise/react": minor
"@monorise/proxy": minor
"monorise": minor
---

A read can now ask for the latest write. `GET /entity/:entityType/:entityId?latest=true` reads strongly consistently, at twice the read capacity. A plain read can lag a write by a moment.

- React: `getEntity` and `useEntity` take `latest: true`. `getEntity` with `latest` reads from the server, skipping the cache, unless `forceFetch: false` is passed. On `useEntity` it sets how the read is made; add `forceFetch: true` to read again on mount. A `latest` fetch isn't shared with a plain fetch in flight. With `customUrl`, the flag is sent to that endpoint. Use it when the answer must include writes this client hasn't seen, such as after a lost response or a `409`.
- Proxy: a get by ID with `?latest=true` has `latest: true`, so a rule can limit it.
