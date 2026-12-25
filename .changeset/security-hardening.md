---
"@monorise/core": patch
"@monorise/react": patch
"@monorise/proxy": patch
"@monorise/sst": patch
"@monorise/cli": patch
"monorise": patch
---

Safer defaults around dependencies, analytics permissions and new projects.

- **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
- **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
- **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
- **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.
