# Architecture

## How config becomes a running API

Monorise uses a small build step to turn entity configs into runnable handlers.

```
monorise.config.ts + entity configs  →  monorise dev/build (CLI)  →  .monorise/config.ts + handlers/  →  SST stack
```

- `monorise.config.ts` points to your entity config directory and optional custom routes (Hono). When analytics is enabled, the CLI also generates its analytics schema manifest from entity and named mutual configs.
- The CLI writes one entry per Lambda function in `.monorise/handlers/` (API, processors, replication, WebSocket, analytics), which SST deploys. Each imports only its function's entry in `monorise/core/handlers/*`, so a function's bundle leaves out the others' code. `.monorise/handle.ts` still exports every handler, for code that points at it.

## SST infrastructure

The `MonoriseCore` SST construct provisions the full runtime infrastructure on AWS:

![Monorise SST Architecture](/monorise-sst.png)

The architecture consists of:

- **API Gateway** — routes HTTP requests to the Hono Lambda handler
- **DynamoDB single table** — stores all entities, mutuals, tags, and unique fields
- **EventBridge bus** — publishes entity lifecycle events (created, updated, mutual processed)
- **Processors** — SQS-backed Lambda functions that react to events and maintain denormalized data
- **DynamoDB Stream** — triggers the replication processor to keep denormalized copies in sync
- **Analytics delivery (optional)** — a second DynamoDB Stream subscriber normalizes canonical entity and mutual metadata changes, sends buffered history through Firehose to S3, and materializes typed Athena current-state and history tables daily

### Analytics path

When `MonoriseCore.analytics` is enabled, DynamoDB Streams with `NEW_AND_OLD_IMAGES` are the canonical analytics source. The analytics subscriber records canonical `INSERT`, `MODIFY`, and `REMOVE` changes with available before and after state, excluding derived list, tag, unique, lock, and replication rows. Firehose stores the event history in S3 under daily `event_date` partitions, with an optional hourly partition for individual datasets. A daily job compacts history to Parquet and merges the latest records into Iceberg current-state tables.

EventBridge is not used for canonical analytics capture because lifecycle events do not provide reliable before-images. It remains available for consumer-defined business-event analytics.

### QFunction (processor pattern)

Each event-driven processor (mutual, tag, tree) uses the **QFunction** pattern — an SQS queue paired with a Lambda function, a Dead Letter Queue for failed messages, and a CloudWatch alarm that publishes to an SNS topic when messages land in the DLQ:

![Monorise QFunction](/monorise-q-function.png)

The flow:
1. Events arrive in the **SQS queue** from EventBridge
2. **Lambda** processes the message (e.g., syncs mutual records, recalculates tags)
3. If processing fails, the message moves to the **DLQ** after retry exhaustion
4. A **CloudWatch Alarm** fires when the DLQ depth exceeds 0
5. The alarm publishes to the configured **SNS topic**

With a queue, failed messages can be redriven from the DLQ once the issue is resolved.

With `eventDelivery: 'direct'`, there is no SQS queue: EventBridge invokes the Lambda with each event, and Lambda retries a failed one before sending it to the DLQ. Lambda polls a queue even while it's empty, and SQS bills every poll, so stages nobody is using can skip the queues. See [Event delivery](/sst#event-delivery).

### Key behaviors

- **Mutual processor**: creates/updates/removes relationship items in both directions with conditional checks and locking.
- **Tag processor**: calculates tag diffs and syncs tag items. It takes `entity-created`, `entity-updated` and `entity-upserted`. Its rule skips events with `hasTags: false`, which Core sets on all three for entity types without tags.
- **Tree processor**: walks configured relationship paths and publishes derived mutual updates.
- **Replication processor**: keeps denormalized copies aligned via stream updates (uses replication indexes). It refreshes a copy only with a later `updatedAt`, and the relationship processor orders a record's events by it too. So an entity's `updatedAt` follows commit order: a write may only raise it, and one that started earlier but commits later, after a slower path or on a Lambda whose clock runs behind, is stamped just past the stored value instead of storing an older one. Under heavy contention on one entity, such as many concurrent adjustments to a counter, a write that keeps losing to others is written without that guarantee after a few tries, as before, rather than failing. The replicator also sets each copy's `dataUpdatedAt` to the entity's `updatedAt`. A relationship row needs it to say which version its copy is, since creating or removing the link moves the row's own `updatedAt` too. Every write of a relationship's copy sets it: creating the link, in a transaction too, and bringing a new link up to date. A row written before Core stored it doesn't have it until its copy is next written. While an older Core still runs, during a deploy or after a rollback, its replicator refreshes a copy's data and leaves `dataUpdatedAt` as it was, so the version is older than the data: a client can take that copy as older than it is, never as newer.
- **Analytics delivery**: captures canonical stream changes into durable S3 history and refreshes Athena current-state tables daily when enabled.

### When copies catch up

A write is saved before Core answers. The copies made from it follow, usually within a second: an entity in lists, tag lists and relationships, its unique values' rows, and its search words. The relationships a field of the entity sets follow too. So a list read straight after a write can miss it.

To read your own write:

- **Read with `?latest=true`** where the API has it: an entity by ID or unique field, and relationships. The entity's own record is always current this way. A relationship read returns the latest relationships, but the entity data in them is still a copy, so read the entity itself when that matters.
- **Use what the write returned.** The React hooks already do: they put your own changes in the cache.
- **For lists and tag lists**, which have no `latest` read, wait for the change instead of reading in a loop. Subscribe with a [WebSocket hook](/websocket) where a page must follow changes. The message comes from the write itself, so a tag list can still lag it by a moment.

There's no signal that every copy has caught up.

### Delete events

`entity-deleted` carries the entity's last `data`, beside its `entityType` and `entityId`, for a consumer that can no longer read it. For a type with unique fields, and in a transaction, that's the data read just before the delete, so a change made in between can be missing. It holds the whole entity, as `entity-created` does, so store and log these events accordingly. Messages to WebSocket clients don't carry it.

## API reference

The default Hono API exposes the following routes under `/core`. Every route that names an entity type answers 404 to one the project doesn't define (`entityTypeCheck` and `mutualTypeCheck` middleware). Every route also checks the request's API key against its policy; see [API Keys](/api-keys).

### Errors

Every error answers JSON with a `code`, so a client can branch on it:

- `400 API_VALIDATION_ERROR`: the body isn't a JSON object, or it or a query parameter fails validation
- An error about one operation of a transaction also has its `operationIndex`, counted from 0. If several are refused, it names one of them
- `409 UNIQUE_VALUE_EXISTS` also has `details`, with the `field` whose value is taken, and in a transaction the `operationIndex`. It names the field, never the value: `{ "code": "UNIQUE_VALUE_EXISTS", "message": "email 'ann@example.com' already exists", "details": { "field": "email" } }`. An `API_VALIDATION_ERROR`'s `details` has zod's `formErrors` and `fieldErrors`
- `400 INVALID_ENTITY_ID`: a create, upsert or transaction chose an `entityId` that no route could read: one that contains `/`, `\`, `?`, `#`, `%` or a control character, ends in a space, or is `.` or `..`
- `401 UNAUTHORIZED`: the `x-api-key` header is missing or the key is unknown
- `403 FORBIDDEN`: the key's policy doesn't grant the request (see [API keys](/api-keys))
- `404 NOT_FOUND`: no route matches the path, or the entity or entity type doesn't exist
- `500 INTERNAL_SERVER_EXCEPTION`: an unexpected error. The response's `id` is logged with the error, so it can be found in the app handler's logs
- `500 EVENT_NOT_SENT`: answered only by a custom route that calls `publishEvent` itself and lets the error through. Core's own routes don't answer it: see below

When a write is saved but an event that follows it can't be sent, even after Core retries it, the request still answers success: the write isn't lost, and failing would only tempt a client to send it again (an adjust would apply twice, a create would make a second entity). The work that event drives (relationships, denormalized copies, tags) doesn't run until the event is sent again. Core logs it as `[monorise] EVENT_NOT_SENT`, with its type and payload, whichever route or processor sent it, and counts it in the `EventsNotSent` CloudWatch metric (namespace `Monorise`, dimension `EventBus`). With `alarms` on, `MonoriseCore` alarms on that metric. Processors that send events still fail the message, so the queue retries it.

### Entity endpoints

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/entity/:entityType` | List entities (paginated, `?limit=20&query=...`) |
| `POST` | `/entity/:entityType` | Create entity |
| `GET` | `/entity/:entityType/unique/:field/:value` | Get entity by unique field. This reads the unique value's copy of the entity, which can lag a write by a moment. `?latest=true` reads the entity that holds the value now, strongly consistently (about four times the read capacity) |
| `GET` | `/entity/:entityType/:entityId` | Get entity by ID. `?latest=true` reads the latest write (a strongly consistent read, at twice the read capacity) |
| `PUT` | `/entity/:entityType/:entityId` | Upsert entity: sets the given fields, creating the entity if it doesn't exist. The body is validated as a create's is, `effect` included, and keeps the fields only `baseSchema` names, as an update does. Always unconditional: `$condition` or `$where` answers `400 API_VALIDATION_ERROR` |
| `PATCH` | `/entity/:entityType/:entityId` | Update entity (partial); supports optional named `$condition` |
| `DELETE` | `/entity/:entityType/:entityId` | Delete entity |
| `POST` | `/entity/:entityType/:entityId/adjust` | Atomic numeric adjustment (body: `{ field: delta }`) |

### Mutual endpoints

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/mutual/:byEntityType/:byEntityId/:entityType` | List mutuals (entities related to a given entity). `?latest=true` reads the latest write, as on an entity get; a chain query reads every hop so |
| `POST` | `/mutual/:byEntityType/:byEntityId/:entityType/:entityId` | Create mutual relationship |
| `GET` | `/mutual/:byEntityType/:byEntityId/:entityType/:entityId` | Get specific mutual. `?latest=true` reads the latest write, as on an entity get |
| `PATCH` | `/mutual/:byEntityType/:byEntityId/:entityType/:entityId` | Update mutual data |
| `DELETE` | `/mutual/:byEntityType/:byEntityId/:entityType/:entityId` | Delete mutual relationship |

### Tag endpoints

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/tag/:entityType/:tagName` | Query tagged entities (`?group=...&query=...&start=...&end=...&limit=...&lastKey=...`) |

### Transaction endpoint

| Method | Route | Description |
|--------|-------|-------------|
| `POST` | `/transaction` | Execute entity operations atomically |

Custom routes can be mounted under `/core/app/*` via `customRoutes` in your monorise config.

### Conditional updates (`$condition`)

Define named `updateConditions` in the entity config, then send the permitted condition name with the update. The server resolves the name to a DynamoDB `ConditionExpression`; raw operators never need to be client-facing.

```json
{
  "status": "confirmed",
  "confirmedAt": "2026-04-13T00:00:00.000Z",
  "$condition": "confirm"
}
```

An adjustment must fit the entity's schema: a field it doesn't declare, a field that isn't a number, or a fraction of an `.int()` field returns `400 INVALID_ADJUSTMENT`, and one that would pass a field's `.min()` or `.max()` returns `409`. For a union, the result must be within one of its number types, wherever the value was before. `.int()` is checked on the adjustment, not on the value already stored. Other rules, such as `.multipleOf()`, `.refine()` and `finalSchema`, aren't checked.

`$condition` is optional for entity updates, but required for adjustments when the entity defines `adjustmentConditions`. A failed condition returns `409 CONFLICT`. See [Entities: Conditional writes](/concepts/entities#conditional-writes) for configuration examples.

A condition declared with `args` takes values with its name. A transaction entry's `condition` takes the same two forms:

```json
{
  "capacity": 20,
  "$condition": { "name": "withinCapacity", "args": { "max": 20 } }
}
```

Args that don't match the condition's schema, and args sent to a condition that declares none, return `400 INVALID_CONDITION`. So does a condition the entity doesn't define, whether its name is unknown or the entity defines no conditions of that kind (`updateConditions` for an update, `adjustmentConditions` for an adjustment), on `PATCH` and `/adjust` and in a transaction.

Response behavior for `PATCH`:

- `200 OK`: update applied
- `409 CONFLICT`: condition failed (`CONDITIONAL_CHECK_FAILED`); a static condition on a missing entity also lands here
- `409 CONFLICT`: a unique field's value is taken (`UNIQUE_VALUE_EXISTS`), as on create and in transactions. `details.field` names the field
- `409 CONFLICT`: another request wrote the same data at the same time (`TRANSACTION_CONFLICT`). Core has already run the write again twice, with a short backoff, so this is rare; retrying is safe
- `404 NOT_FOUND`: entity missing without a condition or while resolving a function condition
- `400 BAD_REQUEST`: validation errors, or an unknown/undefined condition name

::: warning Legacy `$where`
Raw `$where` conditions are deprecated and disabled by default. Enable `allowLegacyWhere` only for trusted compatibility callers; new clients must use named conditions. A compatibility request places the raw clauses under `$where`, for example `{ "status": "confirmed", "$where": { "status": { "$eq": "pending" } } }`.
:::

## How long requests take

This is how long the API's Lambda function ran for each kind of request, once warm. Half of all reads finished within 5.4 ms, and half of all writes within 31.8 ms.

| Reads | Requests | p50 | p90 | p99 |
|---|---|---|---|---|
| Get entity | 6,052 | 5.0 ms | 6.2 ms | 31.9 ms |
| Get entity by unique field | 927 | 5.5 ms | 6.6 ms | 24.3 ms |
| List entities, including searches | 81 | 8.0 ms | 12.0 ms | — |
| List entities by tag | 2,532 | 5.7 ms | 7.4 ms | 33.6 ms |
| List mutuals | 3,937 | 5.8 ms | 7.2 ms | 39.6 ms |
| Get mutual | 998 | 5.7 ms | 6.7 ms | 19.1 ms |
| **All reads** | 14,527 | 5.4 ms | 6.9 ms | 33.5 ms |

| Writes | Requests | p50 | p90 | p99 |
|---|---|---|---|---|
| Create entity | 445 | 30.3 ms | 42.9 ms | 76.6 ms |
| Edit entity | 888 | 22.1 ms | 41.5 ms | 98.3 ms |
| Delete entity | 134 | 24.9 ms | 34.6 ms | 94.3 ms |
| Create mutual | 16 | 32.4 ms | — | — |
| Edit mutual | 47 | 31.7 ms | 42.0 ms | — |
| Delete mutual | 202 | 27.4 ms | 46.5 ms | 139.3 ms |
| Transaction | 844 | 36.7 ms | 59.9 ms | 119.1 ms |
| **All writes** | 2,576 | 31.8 ms | 48.2 ms | 109.6 ms |

p50 is the time half the requests finished within, p90 the time 90% did, and p99 the time 99% did. A dash means there were too few requests for a useful figure.

- **What's left out:** network time, API Gateway, your proxy, and [cold starts](/whats-new-v2#measured). Failed requests aren't counted.
- **What a write covers:** the time until the API answers. Tags, copies and relationships set through an entity's fields are updated just after that.
- **Where it comes from:** one end-to-end test run of a real app on AWS in December 2026, with a v2 pre-release and up to 6 browsers testing at once. The function had 1,024 MB of memory on x86, with an on-demand table in the same region, `ap-southeast-1`.

The records were small. Larger records, longer lists and custom routes that do more work take longer. Some of the reads used `?latest=true`, and the logs don't tell those apart.

## Data layout cheat sheet

| Access pattern | Key structure |
|---------------|---------------|
| Entity metadata | `PK = <entityType>#<entityId>`, `SK = #METADATA#` |
| Entity list | `PK = LIST#<entityType>`, `SK = <entityType>#<entityId>` |
| Mutual records | `MUTUAL#<id>` item + two directional lookups |
| Tag records | `PK = TAG#<entityType>#<tagName>[#group]`, `SK = <sortValue?>#<entityType>#<entityId>` |
| Unique fields | `PK = UNIQUE#<field>#<value>`, `SK = <entityType>` |
| Search index | `PK = SEARCH#<entityType>`, `SK = <word>#<entityId>` |

The replication indexes (`R1PK/R2PK`) support fast updates of denormalized items when entity data changes. An item is in an index only if it has both of that index's keys. A mutual's two directional lookups carry `R2PK`, which names the mutual they belong to, but not `R2SK`, so writing them doesn't also write the mutual index. When a mutual is removed, the replication processor finds them by key. An entity's list, unique-field and search rows work the same way: they carry `R1PK`, which names their entity, but not `R1SK`.

Both indexes project only keys, so refreshing a copy's data doesn't write an index.

When an entity is removed, the replication processor deletes its copies. Its record can run again later, when Lambda retries it or a record before it in its batch, and by then an entity may have been created again under the same id. The processor then reads that entity's `createdAt` and keeps the rows that are that entity's, so it keeps its list, unique-field, email, search, tag and relationship rows. Each copy holds the `createdAt` of the entity it was written for, and a relationship's rows hold the `createdAt` of both its entities.
