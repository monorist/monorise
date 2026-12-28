# SST SDK

The SST SDK (`monorise/sst`) provides infrastructure constructs for deploying monorise on AWS using [SST](https://sst.dev) 4.17.1 or later. It exports two building blocks:

- **`monorise.module.Core`** — the main construct that provisions the entire monorise infrastructure
- **`monorise.block.QFunction`** — a reusable SQS + Lambda + DLQ + alarm pattern for building your own event processors

```ts
// sst.config.ts
async run() {
  const { monorise } = await import('monorise/sst');

  const { bus, api, table, alarmTopic } = new monorise.module.Core('core', {
    allowOrigins: ['http://localhost:3000'],
  });

  new monorise.block.QFunction('email', {
    // ...
  });
}
```

## MonoriseCore

`monorise.module.Core` is the main construct that creates the full monorise runtime infrastructure.

```ts
const { monorise } = await import('monorise/sst');

const { bus, api, table, alarmTopic } = new monorise.module.Core('core', {
  allowOrigins: ['http://localhost:3000'],
  cloudwatchLogRetention: '1 week',
});
```

### Constructor

```ts
new MonoriseCore(id: string, args?: MonoriseCoreArgs)
```

| Arg | Type | Default | Description |
|-----|------|---------|-------------|
| `id` | `string` | — | Unique identifier for the construct (used in resource naming) |
| `allowOrigins` | `string[]` | — | CORS allowed origins |
| `allowHeaders` | `string[]` | `['Content-Type', 'Authorization']` | Additional CORS headers |
| `configRoot` | `string` | — | Custom root path for monorise config |
| `cloudwatchLogRetention` | `sst.aws.FunctionArgs['logging']['retention']` | `'1 month'` | CloudWatch log retention period for Monorise-owned Lambda functions |
| `cloudwatchDashboard` | `{ enabled?: boolean }` | Disabled | Built-in CloudWatch dashboard. Enable to create it |
| `alarms` | `boolean` | `true` | CloudWatch alarms on the dead-letter queues, events that couldn't be sent, search reindex errors and analytics delivery, sent to `alarmTopic` |
| `eventDelivery` | `'queue' \| 'direct'` | `'queue'` | How the bus's events reach the mutual, tag and tree processors: through an SQS queue each, or with EventBridge invoking them directly — see [Event delivery](#event-delivery) |
| `analytics` | `AnalyticsArgs` | Disabled | Opt-in Athena analytics for canonical entity and named mutual data — see [Analytics](#analytics) |
| `webSocket` | `{ enabled: true, entityTypes?: string[], allowUnverifiedTokens?: boolean, handler?: { memory?, timeout? } }` | Disabled | Enable WebSocket support for real-time updates. `entityTypes` limits what's broadcast, and which writes invoke the broadcast Lambda. Connections need a ticket; `allowUnverifiedTokens` accepts `?token=` for local development. Without `entityTypes`, `sst deploy` warns. In an account and region without an API Gateway CloudWatch role, the first deploy sets one, and it stays when the stage is removed: see [AWS account setup](/websocket#aws-account-setup) |

`cloudwatchLogRetention` is passed to SST's Lambda logging configuration for the API handler, replication processor, and built-in event processors. It accepts SST's supported retention values, for example `'1 day'`, `'1 week'`, `'1 month'`, `'1 year'`, or `'forever'`.

`cloudwatchDashboard` controls whether the built-in CloudWatch dashboard is created. It is disabled by default because each dashboard adds cost, and short-lived stages (test, personal dev) rarely need one. A common pattern is to enable it only for production:

```ts
const { bus, api, table, alarmTopic } = new monorise.module.Core('core', {
  cloudwatchDashboard: { enabled: $app.stage === 'production' },
});
```

Disabling it, or leaving it unset, on a stage where the dashboard already exists will destroy the dashboard on the next deploy.

`alarms` controls Core's CloudWatch alarms: one per dead-letter queue, one for events that couldn't be sent, one for search reindex errors, and four for analytics delivery when analytics is on. They're on by default. AWS bills each alarm, so stages that nobody watches can turn them off:

```ts
new monorise.module.Core('core', {
  alarms: $app.stage === 'production',
});
```

The alarm topic is created either way, so processors of your own can still use it.

Each alarm tells the topic when it fires and again when it returns to OK. For a dead-letter queue, OK means the queue is empty. The WebSocket broadcast's dead-letter queue is the exception: nothing replays its messages, so its alarm counts the messages sent to it, and OK means none in the last minute. For the alarms that count failures (events not sent, reindex and backfill errors), it only means there were no new ones in the last five minutes: what failed may still need sending or running again. A new alarm also says it's OK once, when its first data arrives.

### Event delivery

`eventDelivery` decides how the bus's events reach Core's mutual, tag and tree processors.

- **`queue`** (the default): each processor reads an SQS queue. The queue absorbs bursts, hands the function up to 10 events at a time, and retries a failed event twice, 30 seconds apart, before moving it to the dead-letter queue.
- **`direct`**: EventBridge invokes each processor with one event at a time, and there are no queues. Lambda retries a failed event twice, a minute and then two minutes later, then sends it to the dead-letter queue.

Lambda polls a queue even while it's empty, and SQS bills every poll, so each queue costs money on a stage nobody is using. A stage per developer, branch or worktree pays that for each of its queues, all the time. `direct` has nothing to poll, so an idle stage costs nothing for it. Keep `queue` where its buffering and batching matter, usually production:

```ts
const core = new monorise.module.Core('core', {
  eventDelivery: $app.stage === 'production' ? 'queue' : 'direct',
  alarms: $app.stage === 'production',
});
```

`core.eventDelivery` holds the choice, so your own [QFunctions](#qfunction) can follow it.

With `direct`:

- **The dead-letter queues stay**, with their alarms. Nothing polls them, so they cost nothing while empty. A message in one is Lambda's record of the failure, with the event as its `requestPayload`; the processor's logs hold the error, logged with the event. To process the event again, invoke that processor with `requestPayload`, rather than sending it to the bus, which would also deliver it to every other subscriber:

  ```sh
  aws lambda invoke --function-name shop-dev-core-tag-processor \
    --invocation-type Event --cli-binary-format raw-in-base64-out \
    --payload file://event.json /dev/null
  ```

  SQS's redrive doesn't apply, since there's no queue to redrive to.
- **Every event runs on its own.** A queue hands a processor up to 10 events at a time, and the tag processor runs a batch's events one after another, though batches can run at the same time. Delivered directly, quick updates to one entity all run at once. The tag processor doesn't make them wait for each other: a worker that finds the entity's tag lock held marks it and finishes, and the worker holding it processes the entity once more before releasing. Through a queue the same happens between batches.
- **Bursts aren't smoothed.** Each event is its own invocation. Lambda queues the invocations it can't run yet and retries throttled ones for up to 6 hours.

Switching an existing stage creates or deletes the queues, and replaces the bus rules. Messages still in a deleted queue are lost, so switch while the stage is quiet. While it switches, both rules are live for a moment, so an event can reach a processor twice; Core's processors already handle a repeated event, since SQS can deliver one twice too.

### Analytics

Analytics is disabled by default. Set `analytics.enabled: true` to turn on the built-in Athena analytics path. Run `monorise build` before deploying so the generated `.monorise/analytics-manifest.json` is available — deployment fails without it.

Minimal configuration:

```ts
new monorise.module.Core('core', {
  analytics: { enabled: true },
});
```

Full configuration:

```ts
new monorise.module.Core('core', {
  analytics: {
    enabled: true,

    // Omit sensitive top-level data / mutualData fields from all datasets
    fields: { omit: ['passwordHash'] },

    // Per-dataset partition granularity, keyed by dataset name
    // (e.g. 'member_entities', 'enrollment_mutuals')
    partitions: { 'transaction_entities': 'hour' },

    // Bring your own resources instead of Monorise-created ones
    resources: {
      bucket: { arn: 'arn:aws:s3:::my-bucket', name: 'my-bucket', notificationsManaged: true },
      glueDatabase: { name: 'my_glue_db' },
      workgroup: { name: 'my-workgroup' },
    },

    // Required when using fromTableName — acknowledge PITR is enabled
    importedTable: { pointInTimeRecoveryEnabled: true },

    // Server-to-server Athena query API, deployment-managed views, scheduled models
    queryApi: { enabled: true, queries },
    views,
    models,
  },
});
```

#### Analytics args

| Arg | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | `boolean` | `false` | Enable the analytics pipeline. Omitting `analytics` entirely is equivalent to `false` |
| `fields.omit` | `string[]` | `[]` | Top-level `data` / `mutualData` field names excluded from every dataset. All other schema fields are included |
| `partitions` | `Record<string, 'day' \| 'hour'>` | `{}` | Per-dataset partition granularity override, keyed by dataset name. History defaults to daily `event_date` partitions; hourly adds `event_hour` — use only when query volume justifies the small-file and compaction overhead |
| `resources.bucket` | `{ arn, name, notificationsManaged }` | Monorise-created | Supplied S3 bucket for history storage. Must have no existing notifications; set `notificationsManaged: true` so Monorise can configure its backfill notification |
| `resources.glueDatabase` | `{ name }` | Monorise-created | Supplied Glue database |
| `resources.workgroup` | `{ name }` | Monorise-created | Supplied Athena workgroup |
| `importedTable.pointInTimeRecoveryEnabled` | `true` | — | Required acknowledgement when `fromTableName` is used, since DynamoDB does not expose PITR through table metadata. Deployment fails without it |
| `queryApi` | `{ enabled?, queries }` | Disabled | Server-to-server API that executes only named, deployment-defined Athena queries with typed parameters and optional result reuse. See [Analytics: Dashboard query API](/concepts/analytics#dashboard-query-api) |
| `views` | `Record<string, { sql }>` | `{}` | Deployment-managed Athena views for reusable joins and filters. See [Analytics: Views and models](/concepts/analytics#views-and-models) |
| `models` | `Record<string, { sql, schedule, partitionColumn, lookbackDays? }>` | `{}` | Scheduled Iceberg tables refreshed over a trailing window for frequently-queried aggregates. See [Analytics: Views and models](/concepts/analytics#views-and-models) |

You can supply the bucket, Glue database, or workgroup independently; Monorise uses the supplied resource and grants only the permissions needed for ingestion, compaction, catalog management, or querying.

#### What enabling analytics does

When enabled, Monorise captures canonical DynamoDB Stream entity and mutual changes, writes history to S3, and materializes Athena current-state tables daily.

By default, Monorise creates an encrypted, retained S3 bucket, Glue database, and Athena workgroup. S3 and Athena use AWS-managed encryption keys, so no customer-managed KMS key or KMS policy configuration is required. Monorise-created analytics data resources are retained on stack removal and history is retained indefinitely. Apply a lifecycle policy to supplied storage when you need a different retention period.

The first deployment backfills existing canonical state through a DynamoDB point-in-time export and writes `SNAPSHOT` baseline history events. Point-in-time recovery is enabled for Monorise-created tables. A table imported with `fromTableName` must already have point-in-time recovery enabled.

When using `fromTableName`, the table must also already enable DynamoDB Streams with `NEW_AND_OLD_IMAGES`, provide Monorise's `R1` and `R2` GSIs, and enable TTL on `expiresAt`. Name the GSIs `ENTITY_REPLICATION_KEYS_INDEX` and `MUTUAL_REPLICATION_KEYS_INDEX`, projecting only keys. The earlier names, `ENTITY_REPLICATION_INDEX` and `MUTUAL_REPLICATION_INDEX`, still work, and so does projecting more, but then refreshing a copy also writes the index.

See [Concepts: Analytics](/concepts/analytics) for table naming, columns, and Athena query examples.

### Exposed resources

After construction, you can access the created resources to link them to other parts of your stack:

```ts
const { bus, api, table, alarmTopic } = new monorise.module.Core('core', { ... });

// Link the API to a frontend
new sst.aws.Nextjs('Web', {
  link: [api],
});

// Subscribe to the event bus from custom services
bus.subscribe('custom-handler', {
  handler: 'src/handlers/custom.handler',
  link: [table.table],
});
```

| Property | Type | Description |
|----------|------|-------------|
| `api` | `sst.aws.ApiGatewayV2` | API Gateway with CORS, routes to Hono Lambda |
| `devtool` | `sst.Linkable` | Non-secret Core API discovery metadata used by the [Devtool](/devtool); raw API keys are not included |
| `bus` | `sst.aws.Bus` | EventBridge bus for entity lifecycle events |
| `table` | `SingleTable` | DynamoDB single table with GSIs and replication |
| `table.table` | `sst.aws.Dynamo` | The underlying DynamoDB table resource |
| `alarmTopic` | `sst.aws.SnsTopic` | SNS topic Core's alarms notify. Nothing is subscribed to it: subscribe what should receive them (see [Getting alarms](#getting-alarms)). Pass it to your own `QFunction`s so their alarms go to the same place |
| `eventDelivery` | `'queue' \| 'direct'` | How the bus's events reach Core's processors. Pass it to your own `QFunction`s so they follow the same choice |
| `websocket` | `sst.aws.ApiGatewayWebSocket \| undefined` | WebSocket API Gateway — only present when `webSocket.enabled` is set. Provides `.url` (client connection URL) and `.managementEndpoint` (server-side push URL) |

### Getting alarms

Core's alarms notify `alarmTopic`, an SNS topic, and nothing is subscribed to it: subscribe whatever should receive them. For example, a function that posts each alarm to a Slack webhook, and an email address:

```ts
const core = new monorise.module.Core('core', { ... });

const slackWebhook = new sst.Secret('SlackWebhook'); // npx sst secret set SlackWebhook <url>
core.alarmTopic.subscribe('AlarmToSlack', {
  handler: 'src/alarm-to-slack.handler', // posts each SNS message to the webhook
  link: [slackWebhook],
});

new aws.sns.TopicSubscription('AlarmEmail', {
  topic: core.alarmTopic.arn,
  protocol: 'email',
  endpoint: 'ops@example.com', // confirm it from the email AWS sends
});
```

`slackWebhook`, an earlier option, never did anything: no alarm reached Slack through it. Setting it prints a warning at deploy, and it will be removed in the next major version.

### What it provisions

Under the hood, `MonoriseCore` creates:

- **API Gateway v2** with CORS configuration
- **DynamoDB single table** with primary index (`PK`/`SK`) and two keys-only GSIs for replication (`R1PK`/`R1SK`, `R2PK`/`R2SK`)
- **EventBridge bus** for publishing entity events
- **3 QFunction processors** (mutual, tag, tree) — each with an SQS queue (unless `eventDelivery` is `'direct'`), Lambda, DLQ, and CloudWatch alarm
- **Replication processor** — DynamoDB stream subscriber that keeps denormalized data in sync, including the search index. Only writes to entities and mutuals themselves invoke it, not writes to their copies. A record that fails is retried up to 10 times, then sent to the replication dead-letter queue, which has a CloudWatch alarm. A message there names only the failed part of the stream, not the record. Find the error in the replication processor's logs (search for `====REPLICATION_ERROR`) and fix the cause. Then update the affected entity or mutual again, which refreshes its copies, and purge the queue: the alarm stays on while the queue has messages. A deleted record can't be updated, so remove any copies it left behind by hand
- **Search reindex function** — builds the index for existing entities on deploy, whenever the search config changes, and deletes the index of entities that no longer use `search`. It has a CloudWatch alarm on its errors when an entity uses `search`
- **Analytics delivery** (when enabled) — a second DynamoDB Stream subscriber, Firehose delivery to S3, and daily Athena/Glue materialization
- **CloudWatch dashboard** with metrics for all Lambda functions, DLQ depths, and a link to DynamoDB table monitoring (when enabled via `cloudwatchDashboard`)
- **SST DevCommand** — automatically runs `monorise dev` in watch mode during `sst dev`
- **Devtool discovery link** — exposes the Core ID and API URL so `monorise devtool` can connect to deployed stages without a manually configured URL

### Resource names

Core's resources share one prefix, `<app>-<stage>-<id>`, so a stage's resources sort together in the AWS console, next to the names SST generates. For the `core` module of app `shop` on stage `prod`:

| Resource | Name |
|----------|------|
| Table | `shop-prod-core-table` |
| API | `shop-prod-core-api` |
| Event bus | `shop-prod-core-bus` |
| Its rules | `shop-prod-core-mutual-rule`, …; with `eventDelivery: 'direct'`, `shop-prod-core-mutual-direct`, … |
| Mutual, tag and tree queues | `shop-prod-core-mutual-queue`, …; none with `eventDelivery: 'direct'` |
| Their dead-letter queues | `shop-prod-core-mutual-dlq`, … |
| Replication dead-letter queue | `shop-prod-core-replicator-dlq` |
| Functions | `shop-prod-core-app-handler`, `shop-prod-core-mutual-processor`, `shop-prod-core-replicator`, … |
| Alarm topic | `shop-prod-core-alarms` |
| Alarms | `shop-prod-core-mutual-dlq-alarm`, … |
| API access logs | `/aws/vendedlogs/apis/shop-prod-core-api` |
| WebSocket API, when enabled | `shop-prod-core-websocket` |
| WebSocket broadcast dead-letter queue, when enabled | `shop-prod-core-ws-broadcast-dlq` |

Analytics resources keep their own names.

Stages deployed before Monorise 2.0 had generated names, such as `shop-prod-corecoretableTable-abcdefgh`, and functions named `prod-shop-core-…`. On their next deploy:

- **The table, the alarm topic and the API access-log groups keep their names.** AWS can't rename them. A new table would start empty, a new topic would drop the subscriptions you added to receive alarms, and a new log group would start without the old logs. To get the table's new name, move the data to a new stage.
- **The APIs are renamed in place.** Their URLs don't change.
- **The bus and its rules are replaced** under the new names. Rules you added to the bus outside your SST config aren't recreated.
- **The queues are replaced** under the new names. Messages still in the old queues are deleted with them, so redrive or clear the dead-letter queues first, and deploy while the app is quiet.
- **The functions are replaced** under the new names. They keep logging to their existing log groups, `/aws/lambda/prod-shop-core-…`. If an entity uses `search`, the search index is rebuilt once.
- **The alarms are replaced** under the new names.

### DynamoDB table structure

The single table uses the following key schema:

| Field | Type | Purpose |
|-------|------|---------|
| `PK` | `string` | Partition key |
| `SK` | `string` | Sort key |
| `R1PK` / `R1SK` | `string` | Entity replication GSI |
| `R2PK` / `R2SK` | `string` | Mutual replication GSI |

DynamoDB streams are enabled with `new-and-old-images` to power the replication processor.

TTL is always enabled on the `expiresAt` attribute — it isn't user-configurable, since monorise's own internals (mutual/tag locks) and entity-level TTL (see [Entities: TTL](/concepts/entities#ttl-time-to-live)) already assume that attribute name. If you use `fromTableName` to import an existing table, make sure it already has TTL enabled on `expiresAt`.

---

## QFunction

`monorise.block.QFunction` is a reusable construct that pairs an SQS queue with a Lambda function, a Dead Letter Queue, and an optional CloudWatch alarm. Monorise uses it internally for all processors, but you can also use it for your own event-driven workloads. With `eventDelivery: 'direct'`, it has no queue: EventBridge invokes the function directly (see [Event delivery](#event-delivery)).

```ts
const { monorise } = await import('monorise/sst');
const core = new monorise.module.Core('core', { ... });

const emailProcessor = new monorise.block.QFunction('email', {
  handler: 'src/handlers/email.handler',
  memory: '256 MB',
  timeout: '30 seconds',
  visibilityTimeout: '30 seconds',
  eventDelivery: core.eventDelivery, // follow Core's choice
  alarmTopic: core.alarmTopic, // reuse monorise's alarm topic
  environment: {
    SMTP_HOST: process.env.SMTP_HOST!,
  },
});

// Subscribe to events, through the queue or directly
emailProcessor.subscribe(core.bus, 'email-rule', {
  pattern: {
    source: ['my-app'],
    detailType: ['ORDER_CONFIRMED'],
  },
});
```

### Constructor

```ts
new QFunction(id: string, args: QFunctionArgs)
```

`QFunctionArgs` extends `sst.aws.FunctionArgs` with additional queue-specific options:

| Arg | Type | Default | Description |
|-----|------|---------|-------------|
| `id` | `string` | — | Unique identifier |
| `handler` | `string` | — | Lambda handler path |
| `memory` | `string` | — | Lambda memory (e.g., `'512 MB'`) |
| `timeout` | `string` | — | Lambda timeout (e.g., `'30 seconds'`) |
| `eventDelivery` | `'queue' \| 'direct'` | `'queue'` | Through an SQS queue, or with EventBridge invoking the function — see [Event delivery](#event-delivery) |
| `visibilityTimeout` | `string` | — | SQS visibility timeout. `queue` only |
| `maxBatchingWindow` | `string` | — | SQS batching window (e.g., `'1 minute'`). `queue` only |
| `batchSize` | `number` | — | Max messages per Lambda invocation. `queue` only |
| `retries` | `number` | `2` with `direct` | With `direct`, how many times Lambda retries a failed event (0 to 2) before sending it to the DLQ. With `queue`, passed to the function as before |
| `alarmTopic` | `sst.aws.SnsTopic` | — | SNS topic for DLQ alarm notifications |
| `name` | `string` | `<app>-<stage>-<id>-processor` | The function's name |
| `queueName` | `string` | `<app>-<stage>-<id>-queue` | The queue's name. `queue` only |
| `dlqName` | `string` | `<app>-<stage>-<id>-dlq` | The dead-letter queue's name |
| `link` | `any[]` | — | SST resources to link to the Lambda |
| `environment` | `Record<string, string>` | — | Lambda environment variables |

### Exposed resources

```ts
const processor = new QFunction('my-processor', { ... });

processor.queue          // sst.aws.Queue — the main SQS queue; throws with eventDelivery 'direct'
processor.dlq            // sst.aws.Queue — the Dead Letter Queue
processor.function       // sst.aws.Function — the function that processes the events
processor.id             // string — the construct ID
processor.eventDelivery  // 'queue' | 'direct'
processor.subscribe(bus, name, args)  // subscribes the queue, or the function itself, to a bus
```

`subscribe` takes the bus, then the name and arguments SST's `bus.subscribeQueue` takes, and works with either delivery. `bus.subscribeQueue(name, processor.queue, args)` still works with `queue`. With `direct`, another source that invokes `processor.function` asynchronously with EventBridge events, such as a rule on another bus, gets the same retries and DLQ.

With `direct`, Lambda sends failed events to the DLQ with the function's role. `QFunction` links the DLQ for that, but SST adds no linked permissions to a `role` of your own: give it `sqs:SendMessage` on the DLQ, or the deploy fails.

If you name the rule yourself (`transform: { rule: { name } }`), give each delivery its own name. A stage switching delivery creates its new rule before it removes the old one, and EventBridge treats a rule with the same name as the same rule.

### Handling events either way

Through a queue, the function receives a batch of SQS messages, each holding one event, and reports the ones that failed. Delivered directly, it receives the event itself, and fails by throwing. `deliveredRecords` and `reportFailures` from `monorise/core` handle both, so one handler works with either delivery:

```ts
import type { SQSBatchItemFailure } from 'aws-lambda';
import {
  deliveredRecords,
  type ProcessorEvent,
  reportFailures,
} from 'monorise/core';

export const handler = async (event: ProcessorEvent) => {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const record of deliveredRecords(event)) {
    try {
      const { detail } = JSON.parse(record.body);
      await sendEmail(detail);
    } catch {
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return reportFailures(event, batchItemFailures);
};
```

`deliveredRecords` returns SQS records either way: an event delivered directly becomes one record whose `body` is the event and whose `messageId` is the event's ID. It reads SQS messages and EventBridge events only, and throws on anything else, such as an SNS or S3 event. `reportFailures` returns `{ batchItemFailures }` for a queue, and throws for a failed direct event, so Lambda retries it.

### Names

`QFunction` names its resources the way Core does. For `new QFunction('send-email', …)` in app `shop` on stage `prod`:

| Resource | Name |
|----------|------|
| Queue | `shop-prod-send-email-queue` |
| Dead-letter queue | `shop-prod-send-email-dlq` |
| Function | `shop-prod-send-email-processor` |
| DLQ alarm, with `alarmTopic` | `shop-prod-send-email-dlq-alarm`, the dead-letter queue's name plus `-alarm` |

Pass `name`, `queueName` or `dlqName` to choose your own. If a default name would be longer than AWS allows (64 characters for a function, 80 for a queue), SST generates that one instead. That can happen with long stage names, such as ones made from branch names.

A `QFunction` deployed before Monorise 2.0 had generated names. On its next deploy, its queues and function are replaced under the new names. Messages still in the old queues are deleted with them, so redrive or clear the dead-letter queue first. The function keeps logging to its existing log group.

### How it works

1. Messages arrive in the **SQS queue**, or, with `eventDelivery: 'direct'`, EventBridge invokes the function with each event
2. The **Lambda function** processes messages (with `partialResponses` enabled for batch processing)
3. Failed messages are retried, then moved to the **DLQ**: by SQS with a queue, by Lambda when delivered directly
4. If an `alarmTopic` is provided, a **CloudWatch alarm** fires when the DLQ has messages (`ApproximateNumberOfMessagesVisible >= 1`)
5. The alarm notifies the SNS topic, and whatever you subscribed to it (see [Getting alarms](#getting-alarms))

### Use cases

- Custom event processors that react to monorise entity events
- Background jobs (email sending, PDF generation, webhook delivery)
- Any workload that benefits from SQS-backed reliable processing with DLQ and alerting

---

## Naming your own resources

SST names the resources you create `<app>-<stage>-<name><Type>-<random>`, such as `shop-prod-sendemailqueueQueue-ukxwkdkz`. To name them like Monorise's, add a helper to `sst.config.ts` and pass names where each component takes them:

```ts
const named = (id: string) => `${$app.name}-${$app.stage}-${id}`;

// A queue with a function processing it: QFunction names both
new monorise.block.QFunction('send-email', { handler: 'src/email.handler' });

// A function
new sst.aws.Function('report', {
  name: named('report'),
  handler: 'src/report.handler',
});

// A queue, and the function subscribed to it
const jobs = new sst.aws.Queue('jobs', {
  transform: { queue: { name: named('jobs-queue') } },
});
jobs.subscribe({ name: named('jobs-processor'), handler: 'src/jobs.handler' });

// An auth issuer
new sst.aws.Auth('auth', {
  issuer: { name: named('auth-issuer'), handler: 'src/auth.handler' },
});

// The server function of a React Router, Next.js or other server-rendered site
new sst.aws.React('web', {
  transform: { server: { name: named('web-server') } },
});
```

Before you name a resource that already exists:

- **Queues and functions are replaced** under the new name on the next deploy. Messages still in an old queue are deleted with it. A function keeps logging to its existing log group.
- **AWS can't rename a table or a topic**, and a new name replaces it: a table with an empty one, and a topic without the subscriptions added to it. Name them only on new stages. `ignoreChanges` keeps an existing stage's name, as Monorise does for its table:

  ```ts
  new sst.aws.Dynamo('orders', {
    // fields, primaryIndex…
    transform: {
      table: (args, opts) => {
        args.name = named('orders');
        opts.ignoreChanges = [...(opts.ignoreChanges ?? []), 'name'];
      },
    },
  });
  ```

- **Leave buckets to SST.** A bucket's name must be unique across all AWS accounts, so a readable one may already be taken.
- **AWS limits name lengths**: 64 characters for a function, 80 for a queue. Long stage names can go over.
