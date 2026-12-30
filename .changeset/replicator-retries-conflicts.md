---
"@monorise/core": patch
"@monorise/cli": patch
"monorise": patch
---

- **Replication retries conflicting updates at once.** When a transaction was writing a copy that the replication processor had to update, the whole stream record failed and waited for Lambda to retry it. The update is now tried again, up to twice, before the record fails.
- **Its error says what failed.** `REPLICATION_ERROR` is logged with the DynamoDB error behind it.
- **The codemod's import alias.** In a file with its own `mutual`, the helper is imported as `mutualOf`, not `mutualField`, which is also the name of a tree's setting.
