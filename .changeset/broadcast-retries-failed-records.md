---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

A DynamoDB error in the WebSocket broadcast function no longer drops live updates.

- The broadcast function's DynamoDB client makes up to 6 attempts with exponential backoff, not the SDK's default of 3. The API and the `$connect`, `$disconnect` and `$default` functions keep the default.
- A change that still fails because of AWS or the network (a 5xx, throttling, a timeout or a dropped connection) is reported in `batchItemFailures`, and Lambda runs it again. Before, the function logged the error and moved on, so the stream counted that change as delivered and no open connection got it.
- A change that fails for any other reason, such as data that can't be read, is still logged as `Error broadcasting:` and skipped. A relationship change whose data couldn't be read used to fail the whole invocation, so Lambda ran the batch again; it's now skipped like the rest.
- `MonoriseCore`'s broadcast stream subscription now has `ReportBatchItemFailures`, retries a failing change up to 10 times instead of once, then sends it to a new dead-letter queue, `<app>-<stage>-<id>-ws-broadcast-dlq`, which has a CloudWatch alarm unless `alarms` is `false`.

Delivery is at least once: when Lambda runs a change again, it also runs the changes after it in the same batch, so a connection can get the same change twice. Each message has a new `id`. The React hooks handle a repeat; a client of your own should accept one.
