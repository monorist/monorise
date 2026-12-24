---
"@monorise/core": patch
"monorise": patch
---

A tag update no longer lags when another worker holds the entity's tag lock. Through a queue, such an event failed at once and SQS retried it after the visibility timeout, about 30 seconds. Delivered directly, it waited about 3 seconds and then fell to Lambda's retry a minute later, or two. Its tags stayed stale meanwhile, for example a record updated right after it was created stayed listed under its old value.

Now a worker that finds the lock held marks it pending and finishes, with no wait and no retry. The holder releases with one conditional delete, which succeeds only if nothing is pending. A mark makes it fail, so the holder clears the mark, reads the entity again and writes its tags once more. A burst of updates costs the holder one extra pass per round of marks.

A marked change then rides on the holder's event: if the holder fails, its retry, or a redrive from the dead-letter queue, reads the entity again. So a lock is marked only while it's live and held for another event:

- **A redelivery of the holder's own event is retried, as before.** A queue can redeliver it while the first attempt still runs, and Lambda retries one whose attempt crashed. The lock names its event for this.
- **A lock taken by an earlier version is never marked**, since its holder wouldn't see the mark, so a deploy is safe.
- **A late worker tries to take or mark the lock up to 3 times**, for when a third worker takes it in between.
- **The holder stops looping** after 5 passes, or when another pass may not fit in the time left, so a busy record doesn't time out a queue's batch. It fails its event, which reads the entity again.
- **On any failure, the holder releases as before.**

`TagRepository` gains `markLockPending`, `releaseLock` and `clearLockPending`, and `createLock` takes the `eventId` the lock is held for.
