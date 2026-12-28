---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

A DynamoDB error in the WebSocket broadcast function no longer drops live updates.

- The broadcast function's DynamoDB client makes up to 6 attempts with exponential backoff, not the SDK's default of 3. The API and the `$connect`, `$disconnect` and `$default` functions keep the default.
- A change that still fails because of AWS or the network (a 5xx, throttling, a timeout or a dropped connection) is reported in `batchItemFailures`, and Lambda runs it again. Before, the function logged the error and moved on, so the stream counted that change as delivered and no open connection got it.
- A change that fails for any other reason, such as data that can't be read, is still logged as `Error broadcasting:` and skipped. A relationship change whose data couldn't be read used to fail the whole invocation, so Lambda ran the batch again; it's now skipped like the rest.
- In a batch, a failed read of the live feeds that follow a type is read again for the next change of that type. Before, the failure was kept, so every later change of that type failed with it.
- `MonoriseCore`'s broadcast stream subscription now has `ReportBatchItemFailures`. It retries a failing change up to 3 times (once before), and gives up on a change once it's 5 minutes old, since a stuck change holds up the broadcasts after it on its shard. A change it gives up on goes to a new dead-letter queue, `<app>-<stage>-<id>-ws-broadcast-dlq`, which keeps messages for a day. Unless `alarms` is `false`, an alarm fires for each minute in which a change goes there, and clears on its own.

Delivery is at least once: when Lambda runs a change again, it also runs the changes after it in the same batch, so a connection can get a change more than once, up to 4 times. Each message has a new `id`. A retry can also send an older change after a newer one: a deleted item can show again for a moment, until its delete arrives again. The React hooks handle a repeat; a client of your own should accept one.
