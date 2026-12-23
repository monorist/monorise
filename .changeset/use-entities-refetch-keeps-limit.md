---
"@monorise/react": patch
"monorise": patch
---

`useEntities`' `refetch()` now reads again with the hook's `limit`. It passed only `skRange` and `all`, so a hook created with `{ limit: 20 }` refetched without a page size, and Core returned its default page instead of the 20 the hook asked for.
