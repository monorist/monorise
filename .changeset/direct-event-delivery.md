---
"@monorise/sst": minor
"@monorise/core": minor
"monorise": minor
---

`eventDelivery: 'direct'` lets the bus invoke Core's mutual, tag and tree processors directly, without an SQS queue each. Lambda polls a queue even while it's empty, and SQS bills every poll, so every stage paid for its queues all the time, including the many short-lived stages one per developer, branch or worktree. With `direct` there's nothing to poll, so an idle stage costs nothing for them:

```ts
const core = new monorise.module.Core('core', {
  eventDelivery: $app.stage === 'production' ? 'queue' : 'direct',
});
```

`queue` stays the default, and a stage that keeps it sees no change on deploy. With `direct`, Lambda retries a failed event twice, a minute and then two minutes later, and then sends it to the same dead-letter queue, which keeps its alarm. Events aren't batched, and bursts aren't smoothed by a queue. Switching an existing stage creates or deletes its queues and replaces its bus rules, so switch while it's quiet.

`QFunction` takes `eventDelivery` too, and gains `subscribe(bus, name, args)`, which subscribes its queue, or the function itself, to a bus, and exposes its `function`. A direct `QFunction` has no `queue`, and reading it throws; its `retries` (0 to 2, default 2) sets Lambda's retries. Pass `core.eventDelivery` to follow Core's choice.

Delivered directly, each event runs on its own, so quick updates to one entity run at once. The tag processor handles that without waits or retries: a worker that finds the entity's tag lock held marks it pending, and the holder processes the entity once more before releasing.

`monorise/core` exports `deliveredRecords` and `reportFailures`, so one handler works with either delivery: `deliveredRecords(event)` gives SQS-shaped records for a batch or a single EventBridge event, and throws on any other event, and `reportFailures(event, batchItemFailures)` returns the failures to SQS, or throws for a failed direct event so Lambda retries it.
