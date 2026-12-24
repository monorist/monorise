---
"@monorise/core": patch
"monorise": patch
---

The mutual processor now runs an `asEntity` projection's create hook again when it retries a run that failed after creating the link. It saves the link and its projection in one transaction, then runs `afterCreateEntityHook` to send the projection's `ENTITY_CREATED` and relationship events. If that hook failed, the retry found the link already there and left it, so those events were never sent. Now, when a retry finds a kept `asEntity` link created at its own event's `publishedAt`, it reads the projection and runs the hook again. Only a retry can find that, since a successful run's lock makes later copies of the event skip. A run can also fail after the hook succeeds, so the projection's events can be sent twice, as events can be.
