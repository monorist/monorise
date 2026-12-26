---
"@monorise/core": patch
"monorise": patch
---

Core's logs no longer show the full message of a validation error from `zod/v4-mini` or `zod/v4/core`, which can quote the values it refused. They name the field and the kind of problem, as they already do for other Zod errors.
