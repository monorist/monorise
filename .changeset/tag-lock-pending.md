---
"@monorise/core": patch
"monorise": patch
---

A tag update no longer lags when another worker holds the entity's tag lock. Through a queue, such an event failed at once and SQS retried it after the visibility timeout, about 30 seconds. Delivered directly, it waited about 3 seconds and then fell to Lambda's retry a minute later, or two. Its tags stayed stale meanwhile, for example a record updated right after it was created stayed listed under its old value.

Now a worker that finds the lock held marks it pending and finishes, with no wait and no retry. The holder releases with one conditional delete, which succeeds only if nothing is pending. A mark makes it fail, so the holder clears the mark, reads the entity again and writes its tags once more. A burst of updates costs the holder one extra pass per round of marks.

- An entity still changing after 5 passes is left to the holder's own retry.
- On any failure the holder releases as before, and its retry reads the entity again.
- `TagRepository` gains `markLockPending`, `releaseLock` and `clearLockPending`.
