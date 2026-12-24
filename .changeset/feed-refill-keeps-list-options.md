---
"@monorise/react": patch
"monorise": patch
---

A live feed's refill, and `refetchMutuals`, read a relationship list again with the options its first page was read with (`limit`, `params`, `customUrl`). They read with no limit, and Core then returns every item, so on every connect a list opened with `{ limit: 50 }` came back whole, its entire history.
