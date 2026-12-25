---
"@monorise/core": patch
"@monorise/proxy": patch
"monorise": patch
---

Chain queries and transactions do no more reads than they need.

- **Chain queries** read each entity of a hop once, however many paths lead to it. A chain that went back and forth between two types multiplied its reads at every hop. The result no longer repeats a relationship found by several paths. For an entity linked to several parents in a chain, `monorise/react` keeps one of those links, as before, but it may now be another one. A `chainEntityQuery` of more than 10 types answers 400.
- **Transactions** of more than 100 operations, which DynamoDB can't commit, are refused before anything is read.
- **`createProxyHandler`** refuses both with `400 BAD_REQUEST` before it runs any rule.
