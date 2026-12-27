---
"@monorise/core": patch
"monorise": patch
---

The mutual processor takes a lock that has expired but that DynamoDB hasn't deleted yet. A worker that crashed or timed out while holding a lock no longer blocks every later relationship update for that entity until TTL removes it, which can take days. This is the same fix #408 made for the tag worker.

- The lock lasts until 5 seconds after the worker's Lambda deadline, even when it's taken after waiting for another worker. Without a Lambda context it lasts 15 minutes, Lambda's longest timeout. It was a fixed 5 minutes.
- A worker that stopped can take its lock back with its own retried event, which has the same version, once the lock expires. While the lock is still held, that retry waits instead of being skipped as stale.
- A run that fails after taking the lock (an error while processing, or the final `entity-mutual-processed` event not sent) now marks the lock expired (the new `expireMutualLock`, only for its owner) instead of releasing it, so its retry takes the lock and runs. Before, the retry, carrying the same version, was skipped as a duplicate and the relationship change was lost. The lock is released only once a run has fully succeeded.
- **Expect more messages in the mutual dead-letter queue.** An event that fails every time, say because a `mutualDataProcessor` throws, now uses all its retries, lands there and sets off its alarm. It used to be dropped after one try.
- `createMutualLock` returns an owner token. `deleteMutualLock`, given it, releases only while that owner holds the lock. The processor no longer releases a lock it failed to take, which used to free another worker's lock. And if the write that takes the lock lands but its response is lost, the worker sees its own token and keeps the lock, rather than wait on itself until the lock expires.
- Stale events (older than the last version taken) are still skipped. So is a duplicate of an event that already ran, until that run's lock expires. A later duplicate runs again: its writes change nothing, as each is conditioned on the relationship's last update time, but it publishes `entity-mutual-processed` again.
