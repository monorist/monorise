---
"@monorise/core": patch
"@monorise/cli": patch
"monorise": patch
---

- **Replication retries conflicting writes at once.** When a transaction was writing the same row, the replication processor failed the whole stream record and waited for Lambda to retry it. It now tries that write again, up to twice, before failing the record.
- **Its error says what failed.** `REPLICATION_ERROR` is logged with the DynamoDB error behind it.
- **The codemod's import alias.** In a file with its own `mutual`, the helper is imported as `mutualOf`, not `mutualField`, which is also the name of a tree's setting.
