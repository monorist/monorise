---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

The replication processor no longer loses failed records, and runs far less often.

- **Failed records are retried.** The processor reported records it couldn't replicate, but its stream subscription didn't tell Lambda to read that report, so the failed record and the rest of its batch were skipped, leaving copies stale. They're now retried up to 10 times, then sent to the replication dead-letter queue. A record that keeps failing holds up its stream shard until then.
- **One failing record no longer stops the others in its batch** from being replicated.
- **Entities with many copies replicate fully.** When an entity's copies took more than one page to list, the processor read the first page over and over until it timed out, and updated or deleted none of them.
- **Only writes to entities and mutuals invoke it.** Writes to tags, locks and copies, including its own, used to invoke it just to be ignored.

Upgrade both packages and redeploy. Copies that are already stale are corrected the next time their entity changes.
