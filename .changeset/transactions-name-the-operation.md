---
"@monorise/core": patch
"@monorise/proxy": patch
"@monorise/sst": patch
"@monorise/cli": patch
"monorise": patch
---

A transaction's errors say which operation they refuse.

- **`operationIndex`.** When Core refuses one operation of `POST /transaction`, such as for an invalid condition, ID, payload or adjustment, or a unique value that's taken, the answer names it, counted from 0. In-process callers find it on the error. If several are refused, it names one of them.
- **An operation that isn't an object,** such as `null`, answers `400 TRANSACTION_INVALID_OPERATION`. It answered 500.
- **Analytics models.** A model whose `schedule` isn't `rate(...)`, `cron(...)` or `at(...)`, which is all AWS takes, now fails before anything is deployed, with an error that names the model.
- **Devtool.** It reads fields through Zod 4 wrappers such as `lazy`.
- **Proxy.** The examples in its doc comments use neutral names.
