---
"@monorise/react": patch
"monorise": patch
---

When `adjustEntity` is refused with a `409` (its condition failed), it now reads the entity again with `latest: true`. A 409 usually means another write just changed the entity, and the eventually consistent read it made before could still return the copy from before that write, so the screen kept showing a stale value. The strongly consistent read costs twice a plain one, and happens only on a conflict.
