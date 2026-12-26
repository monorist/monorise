---
"@monorise/react": patch
"monorise": patch
---

`useEntityByUniqueField` no longer sends its lookup again and again when the answer is an entity that has since changed the value, as when its unique row lags an edit. It asks once and shows nothing. `refetch`, another value or a new mount asks again. If the entity it found gives the value up and later takes it back, the hook shows it again.
