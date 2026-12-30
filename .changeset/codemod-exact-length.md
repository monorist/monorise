---
"@monorise/cli": patch
"monorise": patch
---

The v2 codemod keeps a mutual field's `.length()` when a `.min()` or `.max()` comes with it: `.length(3).max(5)` becomes `{ min: 3, max: 3 }`, not `{ min: 3, max: 5 }`.
