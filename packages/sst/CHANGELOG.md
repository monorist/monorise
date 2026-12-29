# @monorise/sst

## 4.7.0-dev.14

### Patch Changes

- 19c5e95: `defineEntity` and `defineMutual` replace `createEntityConfig` and `createMutualConfig`, and Zod 4 replaces Zod 3. Stored data doesn't change. `npx monorise codemod <folder>` converts most of your configs. See the "Upgrading entity configs" guide.

  - **One list of fields.** `fields` replaces `baseSchema` and `createSchema`. Core derives what a create and an update take from it. An unknown field is refused with a 400, where it was dropped before.
  - **Rules.** `rules` replaces `effect`. A rule across fields holds for creates, updates, upserts, adjustments and transactions, from the API or your own code. An update reads the fields it leaves out from the stored entity, and is written only if they stay the same.
  - **`immutable` and `serverOnly` fields.** Clients can't change the first or write the second. A `full` API key and Core services can.
  - **Mutual fields.** `mutuals` replaces `mutual`. A field takes IDs, or `{ id, data }` to send a mutual's data with it, which is checked with the request. An entity can't have two mutual fields to the same type.
  - **Trees.** `mutual.prejoins` is now `trees`.
  - **Defaults on read.** A field added with a `.default()` reads with it on records written before. An adjustment of a field that isn't stored starts from its default, not 0.
  - **Generated code.** `Schemas[Entity.X]` replaces `FormSchema`, with `create`, `update` and `stored`. A mutual's data is typed in React.
  - **`asEntity` in one place.** `?asEntity=` and `options.asEntity` can only repeat the one in the pair's `defineMutual`, whose entity every change to the mutual's data is checked by.
  - **Proxy.** Mutual data sent with a mutual field in an update is also shown to rules as a mutual `update`. An operation's `kind` for a mutual is `'mutual'`, not `'relationship'`, and `RelationshipOperation`, `RelationshipAction` and `RelationshipRules` are `MutualOperation`, `MutualAction` and `MutualRules`.

  Removed: `$where` and `allowLegacyWhere` (use `updateConditions`), `adjustmentConstraints` (use `.min()`, `.max()` or `adjustmentConditions`), `searchableFields` (use `search`, which matches from the start of a word) and `authMethod`.

## 4.7.0-dev.13

### Patch Changes

- 8ff6c82: A DynamoDB error in the WebSocket broadcast function no longer drops live updates.

  - The broadcast function's DynamoDB client makes up to 6 attempts with exponential backoff, not the SDK's default of 3. The API and the `$connect`, `$disconnect` and `$default` functions keep the default.
  - A change that still fails because of AWS or the network (a 5xx, throttling, a timeout or a dropped connection) is reported in `batchItemFailures`, and Lambda runs it again. Before, the function logged the error and moved on, so the stream counted that change as delivered and no open connection got it.
  - A change that fails for any other reason, such as data that can't be read, is still logged as `Error broadcasting:` and skipped. A relationship change whose data couldn't be read used to fail the whole invocation, so Lambda ran the batch again; it's now skipped like the rest.
  - In a batch, a failed read of the live feeds that follow a type is read again for the next change of that type. Before, the failure was kept, so every later change of that type failed with it.
  - `MonoriseCore`'s broadcast stream subscription now has `ReportBatchItemFailures`. It retries a failing change up to 3 times (once before), and gives up on a change once it's 5 minutes old, since a stuck change holds up the broadcasts after it on its shard. A change it gives up on goes to a new dead-letter queue, `<app>-<stage>-<id>-ws-broadcast-dlq`, which keeps messages for a day. Unless `alarms` is `false`, an alarm fires for each minute in which a change goes there, and clears on its own.

  Delivery is at least once: when Lambda runs a change again, it also runs the changes after it in the same batch, so a connection can get a change more than once, up to 4 times. Each message has a new `id`. A retry can also send an older change after a newer one: a deleted item can show again for a moment, until its delete arrives again. The React hooks handle a repeat; a client of your own should accept one.

- 330daeb: An upsert (`PUT /entity/:entityType/:entityId`) now validates, stores and tags an entity as create and update do.

  - **Tags.** An upsert sends only `entity-upserted`, and the tag processor didn't take it, so an upserted entity's tags were never written or moved. The tag processor's rule now takes `entity-upserted` too, and the event carries `hasTags`, so the rule skips it for types without tags, as it does `entity-created` and `entity-updated`. Upsert still sends no `entity-created` or `entity-updated`, so your own rules on those see no new events. Deploy to update the rule. Nothing backfills tags: an entity last written by an upsert before the deploy has no tags until its next write.
  - **`effect`.** The body is now checked against the type's merged schema, `effect` included, as a create's is. That applies whether the upsert creates the entity or overwrites it. On an overwrite, a relationship that `createMutualSchema` requires is still not required. A body the `effect` refuses answers `400 API_VALIDATION_ERROR`, and nothing is written. So does a body the `effect` throws on, such as an overwrite that leaves out a relationship the `effect` reads without checking it's there: write the check to allow the field to be missing.
  - **Fields only `baseSchema` names.** For a type with a `createSchema`, an upsert dropped the fields that only `baseSchema` names, so they were never stored, though `PATCH` stores them. It now keeps them, both when it creates the entity and when it overwrites it. As in `PATCH`, one the body leaves out keeps its stored value: its `.default()` isn't written. A field no schema names is still dropped.

  Changes to what an upsert accepts, each matching what create already enforces:

  - An invalid value in a field only `baseSchema` names now refuses the whole upsert with `400 API_VALIDATION_ERROR`. Before, the field was dropped and the rest written.
  - If `baseSchema` isn't `.partial()`, the fields it requires that `createSchema` leaves out are now required on every upsert, overwrites included.

## 4.7.0-dev.12

### Minor Changes

- 2e9c8e5: - **`entity-deleted` events carry the entity's last `data`**, so a consumer can tell, say, which parent a deleted record belonged to. It's the whole entity, as in `entity-created`. WebSocket messages don't carry it. A `deleteEntity` in a transaction now always reads the entity first. There, and for types with unique fields, a change made between that read and the delete can be missing from the data.
  - **Alarms say when they clear.** Every alarm of Core and `QFunction` now notifies the alarm topic on returning to OK too. For the alarms that count failures, OK means no new ones, not that the failed work was redone. A dead-letter queue's alarm keeps its state while SQS reports nothing. **On the first deploy after upgrading**, each alarm that had no data, typical of an unused dead-letter queue's, can send one OK, then or when its first data arrives.
  - **A relationship made through the API or a transaction whose entity was deleted while it was being linked** is removed at once, and no longer announced as created: no `MUTUAL_CREATED` event, and no events for its `asEntity` entity.
  - **`mutualRepository.listEntitiesByEntity` takes `ExpressionAttributeNames`**, so its `ProjectionExpression` can name fields under `data`.

### Patch Changes

- 8e99f5f: `slackWebhook` on `MonoriseCore` is deprecated. It never did anything: nothing read it, so no alarm reached Slack through it, though the docs said it connected the alarm topic to Slack. Setting it now prints a warning at deploy. It stays in the type so apps that set it still compile, and will be removed in the next major version.

  To receive Core's alarms, subscribe to `alarmTopic`: the SST docs' new "Getting alarms" section shows a function posting to a Slack webhook, and an email subscription.

## 4.7.0-dev.11

### Minor Changes

- 3feff08: Search rows no longer use the replication index. The replicator already finds them by an entity's words, so they're left out, which saves an index write for each word when it's indexed, and another when it's removed.

  - **Changing a search config:** the rebuild on deploy now ends by going through the type's search rows and deleting those that shouldn't be there: of words the new config doesn't index, and of deleted entities. It reads every search row and its entity, and first waits 90 seconds for older functions to finish, so it takes longer than before. Queries scan every entity until it's done, as they already did.
  - **Removing `search` from an entity, or the entity itself:** the next deploy deletes its search rows. They used to stay.
  - **The reindex function is now always deployed**, also when no entity uses `search`, so it can delete the rows of those that did. It costs nothing while idle, and has an alarm only when an entity uses `search`.
  - **A future change to how text is split into words** rebuilds every index on the next deploy.

  ### Upgrading

  - **Rebuild the search index after the replicator loses a change.** That's after its dead-letter queue alarm, or after anything that recreates the table's stream or the replicator's subscription. A search row left by a lost change used to be corrected by the entity's next change, and removed with the entity. Now search can return it, with old data or for a deleted entity, until a rebuild:

    ```bash
    aws lambda invoke --function-name <app>-<stage>-<id>-search-reindex \
      --payload '{"action":"start","force":true}' --cli-binary-format raw-in-base64-out /dev/null
    ```

  - **Upgrade the CLI, Core and SST together.** Without the new CLI, there's no reindex function when no entity uses `search`.
  - **Rows written before the upgrade** stay in the index until they're deleted, which is harmless.
  - **`SearchRepository.existingWords` is removed.** Nothing replaces it. To list an entity's words, use `indexedWords` on its data.

## 4.7.0-dev.10

### Minor Changes

- 8ec12ac: Replication writes its indexes far less.

  - **Refreshing copies:** the two replication indexes now project only keys, so refreshing a copy's data no longer writes an index. That saves one index write per copy: an entity with a list row, a unique value, a tag and 10 relationships saves 13 on each change.
  - **List and unique-value rows** are no longer in an index. The replicator finds them by key, which saves an index write each when they're created and deleted, and reaches a row the index doesn't list yet.
  - **WebSocket connections:** the two records written on connect are no longer in an index either.

  ### Upgrading

  **The deploy replaces both indexes.** DynamoDB can't change what an index projects, so there are two new ones, `ENTITY_REPLICATION_KEYS_INDEX` and `MUTUAL_REPLICATION_KEYS_INDEX`. The deploy deletes the old two, then builds these. The table and its data stay. This applies to any upgrade from an earlier version, stable 4.x included.

  - **Deploy while the app is quiet.** Until the indexes are built, which takes minutes, or longer for a large table, changes aren't copied to lists, tags and relationships, and a removed entity's copies stay. Each failed change is retried, up to 10 times, then goes to the replicator's dead-letter queue. The replicator in 4.x doesn't retry, so it misses every change made in between.
  - **After the deploy,** a copy that missed a change is corrected the next time its entity changes. A removed entity's leftover copies need deleting by hand.
  - **Don't roll back Core, alone or with SST.** An earlier replicator can't find the list and unique-value rows written since the upgrade, so their data goes stale, and after an entity is removed it can stay listed and its unique values stay taken. An earlier Core alone also doesn't know the new indexes, so replication fails.
  - **Removing a field from `uniqueFields`:** rows written for that field since the upgrade are no longer found, by the replicator or when an entity is deleted. Delete its `UNIQUE#<field>#<value>` rows when you remove the field, or their values are still taken if you make it unique again.

  Tables with the old indexes keep working, through the old names: one imported with `fromTableName`, or one made by an earlier `@monorise/sst`. Add the new indexes to an imported table to get the first saving.

### Patch Changes

- 7a2bdfe: The packages no longer ship files that aren't theirs. `@monorise/sst` and `monorise` included about 384 generated files of SST's own source types, and the types of Monorise's tests and build config.

  `QFunction.subscribe` now declares its return type from your app's SST, as `ReturnType<sst.aws.Bus['subscribe']>` or that of `subscribeQueue`. It used to refer to the files that are gone.

  `@monorise/cli`'s `main` and `types` point to files that exist.

- a80c712: A transaction's errors say which operation they refuse.

  - **`operationIndex`.** When Core refuses one operation of `POST /transaction`, such as for an invalid condition, ID, payload or adjustment, or a unique value that's taken, the answer names it, counted from 0. In-process callers find it on the error. If several are refused, it names one of them.
  - **An operation that isn't an object,** such as `null`, answers `400 TRANSACTION_INVALID_OPERATION`. It answered 500.
  - **Analytics models.** A model whose `schedule` isn't `rate(...)`, `cron(...)` or `at(...)`, which is all AWS takes, now fails before anything is deployed, with an error that names the model.
  - **Devtool.** It reads fields through Zod 4 wrappers such as `lazy`.
  - **Proxy.** The examples in its doc comments use neutral names.

## 4.7.0-dev.9

### Minor Changes

- 259e867: Each Lambda function now bundles only what it runs. Before, every function's bundle carried every handler: the API's routes, every processor, and the analytics SDK clients (S3, Lambda, Athena, Firehose), even with analytics off.

  - **Core** has an entry point per function, `@monorise/core/handlers/*` (`monorise/core/handlers/*`), built with code splitting. Each builds the same handler as `CoreFactory`, from the same config. The replication processor no longer imports the search reindex's Lambda client.
  - **The CLI** generates `.monorise/handlers/<function>.ts`, one per function, each importing only its own Core entry. `.monorise/handle.ts` is generated as before, for code that points at it.
  - **`MonoriseCore`** points each function at its own entry.

  Measured on an example project, minified as SST bundles it: the API, processor and WebSocket functions went from 1,030 KB each to 700–770 KB, and analytics functions to 285–600 KB. Module load time on Node 22 dropped from 50 ms to 34–38 ms (measured on a Mac, not on Lambda).

  Core is marked side-effect free (`"sideEffects": false`), so this holds even when your custom routes import values such as `requires` or `StandardError` from Core's root: the bundler drops the processors only the root re-exports. Core's `exports` keep `require('@monorise/core')` and `@monorise/core/dist/*` working.

  **Upgrading:**

  - Upgrade `@monorise/core`, `@monorise/cli` and `@monorise/sst` together (the combined `monorise` package does): the new `MonoriseCore` points at files only the new CLI writes, and those import entries only the new Core has.
  - Run `monorise build` (or `monorise dev`) before deploying, so `.monorise/handlers/` exists.

### Patch Changes

- b53c831: The replication processor's dead-letter queue has a CloudWatch alarm, like Core's other dead-letter queues. It goes off when a change couldn't be copied after every retry, and is sent to `alarmTopic`. AWS bills it as one more alarm per stage; `alarms: false` leaves it out with the rest.
- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 4.7.0-dev.8

### Patch Changes

- 7db89bc: The replication processor no longer loses failed records, and runs far less often.

  - **Failed records are retried.** The processor reported records it couldn't replicate, but its stream subscription didn't tell Lambda to read that report, so the failed record and the rest of its batch were skipped, leaving copies stale. They're now retried up to 10 times, then sent to the replication dead-letter queue. A record that keeps failing holds up its stream shard until then.
  - **One failing record no longer stops the others in its batch** from being replicated.
  - **Entities with many copies replicate fully.** When an entity's copies took more than one page to list, the processor read the first page over and over until it timed out, and updated or deleted none of them.
  - **Only writes to entities and mutuals invoke it.** Writes to tags, locks and copies, including its own, used to invoke it just to be ignored.

  Upgrade both packages and redeploy. Copies that are already stale are corrected the next time their entity changes.

- 494b079: The tag processor no longer runs for entity types without tags. Every create and update of any entity used to go through its queue and invoke it, just for it to find nothing to do.

  `entity-created` and `entity-updated` events now carry `hasTags`, and the tag processor's rule skips those with `hasTags: false`. An event without it, such as one your own code publishes, is still delivered. Other rules on the bus aren't affected.

## 4.7.0-dev.7

### Minor Changes

- dee32c7: `eventDelivery: 'direct'` lets the bus invoke Core's mutual, tag and tree processors directly, without an SQS queue each. Lambda polls a queue even while it's empty, and SQS bills every poll, so every stage paid for its queues all the time, including the many short-lived stages one per developer, branch or worktree. With `direct` there's nothing to poll, so an idle stage costs nothing for them:

  ```ts
  const core = new monorise.module.Core("core", {
    eventDelivery: $app.stage === "production" ? "queue" : "direct",
  });
  ```

  `queue` stays the default, and a stage that keeps it sees no change on deploy. With `direct`, Lambda retries a failed event twice, a minute and then two minutes later, and then sends it to the same dead-letter queue, which keeps its alarm. Events aren't batched, and bursts aren't smoothed by a queue. Switching an existing stage creates or deletes its queues and replaces its bus rules, so switch while it's quiet.

  `QFunction` takes `eventDelivery` too, and gains `subscribe(bus, name, args)`, which subscribes its queue, or the function itself, to a bus, and exposes its `function`. A direct `QFunction` has no `queue`, and reading it throws; its `retries` (0 to 2, default 2) sets Lambda's retries. Pass `core.eventDelivery` to follow Core's choice.

  Delivered directly, the tag processor waits up to a few seconds for an entity's lock that another worker holds before handing the event back to be retried: each event runs on its own, so a burst of updates to one entity would otherwise use up its retries and land in the dead-letter queue. Through a queue it fails at once, as before.

  `monorise/core` exports `deliveredRecords` and `reportFailures`, so one handler works with either delivery: `deliveredRecords(event)` gives SQS-shaped records for a batch or a single EventBridge event, and throws on any other event, and `reportFailures(event, batchItemFailures)` returns the failures to SQS, or throws for a failed direct event so Lambda retries it.

- bcb2074: `@monorise/sst` needs SST 4.17.1 or later, and warns at deploy when WebSocket is on without `entityTypes`.

  - **SST 4.17.1 or later (peer dependency `^4.17.1`, was `^4.7.3`).** Turning WebSocket on makes SST set API Gateway's account-wide CloudWatch role when the region has none. Before SST 4.17.1, the stage that set it unset it again on its next deploy or removal, breaking logging for every REST and WebSocket API in that region of the account. From 4.17.1 the setting is kept. Upgrade SST before upgrading. If a stage set the role on an earlier SST, check the setting after its first deploy on 4.17.1 or later.
  - **A deploy warning without `webSocket.entityTypes`.** Without it, every write in the table invokes the broadcast function and every entity type is broadcast. `sst deploy` now prints a warning naming the component. Nothing else changes, and an empty list is still refused.

## 4.7.0-dev.6

### Minor Changes

- 5b782d6: WebSocket connections need a ticket, and see only what it grants.

  **Behaviour change:** `$connect` no longer accepts `?token=` or an `Authorization` header. Both took the value as the caller's ID without checking it, and the connection could then subscribe to any entity type, any relationship list or any ephemeral channel. Connect with a ticket instead. For local development, `webSocket: { enabled: true, allowUnverifiedTokens: true }` on `MonoriseCore` accepts tokens again.

  - **Tickets name a subscriber and grants.** `POST /ws/ticket/:entityType/:entityId` (and `generateWebSocketTicket`) take `subscriberId`, who the connection belongs to (defaults to `entityId`), and `grants`: `entityTypes`, `mutuals` and `channels` (a trailing `*` grants a prefix). A ticket-scoped connection follows its feed, and may subscribe to, or send on, only what its ticket grants. Anything else gets an `error` message with code `NOT_ALLOWED`. An ephemeral message's `senderId` is the subscriber.
  - **Close a subscriber's connections:** `DELETE /ws/subscriber/:subscriberId/connections` (`full` keys), `closeWebSocketConnections` in `@monorise/proxy`, or `container.websocketService.closeSubscriberConnections`. It removes the connections' records, closes them through API Gateway, and retires tickets issued to the subscriber before the call.
  - **Broadcast only some entity types:** `webSocket.entityTypes` on `MonoriseCore` filters the broadcast Lambda's table-stream event source to those types, so writes to other types never invoke it. A relationship is broadcast when both its types are listed.
  - **Cheaper feed fan-out:** a feed notes which entity types it follows. A change no live feed follows skips the fan-out, and otherwise only the changed entity's relationships with feed entity types are read, instead of every relationship it has with one query each.
  - **React:** `initializeWebSocketManager(WebSocketManager, url, { getTicket })` connects the shared socket behind `useEntitySocket`, `useMutualSocket` and `useEphemeralSocket` with a fresh ticket on every connect and reconnect.
  - **`monorise init`** generates a ticket route that passes `subscriberId`.

  Feeds of connections opened before the upgrade resume once they reconnect with a new ticket.

### Patch Changes

- ca871f4: An event Core can't send is no longer lost silently.

  - **EventBridge entry failures:** EventBridge answers 200 when it doesn't accept an entry, and the SDK doesn't retry that. `publishEvent` now checks each entry and retries one EventBridge didn't accept, twice, with backoff. If the event still isn't sent, `publishEvent` logs `[monorise] EVENT_NOT_SENT` with the event's type and payload, counts it in the `EventsNotSent` CloudWatch metric (namespace `Monorise`, dimension `EventBus`), and throws `EVENT_NOT_SENT`.
  - **Requests answer as saved:** when a write is saved but an event that follows it can't be sent, Core's routes (create, update, upsert, adjust, delete, the relationship routes and transactions) still answer success, once every other event has been sent. The lost event is logged and counted. Before, a lost relationship event (`entity-mutual-to-update`, `entity-mutual-to-create`) vanished with no trace, and a lost entity event (`entity-updated`, `entity-created`, …) answered `500 INTERNAL_SERVER_EXCEPTION` for a write that was saved.
  - **Alarm:** with `alarms` on, `MonoriseCore` adds a CloudWatch alarm on `EventsNotSent` for its bus, sent to `alarmTopic`.
  - **Mutual creates:** a mutual create whose `asEntity` projection couldn't send one of its own events still sends `mutual-created`.
  - **Processors** that send events still fail the message when one isn't sent, so the queue retries it. The create-entity processor doesn't retry a `create-entity` event whose entity was saved, since a retry would create the entity again; its lost events are logged.
  - **Custom routes** that call `publishEvent` and let `EVENT_NOT_SENT` through answer `500 { code: 'EVENT_NOT_SENT', message, id }`, saying the write was saved.

## 4.7.0-dev.5

### Minor Changes

- 2a48692: Core's errors all answer JSON with a `code`:

  - An unknown path answers 404 `{ code: 'NOT_FOUND' }` instead of 500. Core's error handler ran as the last middleware, so a path with no route never reached Hono's not-found handler.
  - An unexpected error answers 500 `{ code: 'INTERNAL_SERVER_EXCEPTION', id }`, and is logged with that `id`. The error handler now runs as Hono's error handler; as a middleware it never saw thrown errors, which got a plain-text "Internal Server Error".
  - A missing or unknown API key answers 401 `{ code: 'UNAUTHORIZED', message: 'Missing or unknown API key' }`, matching the proxy's 401, instead of `{ status, message }` with a generic message. The analytics query API answers the same.

  Core no longer defines the `endpoint-error` event (`EVENT.GENERAL.ENDPOINT_ERROR`). Its handler never ran, so the event was never published.

- fc64a83: `alarms: false` turns off Core's CloudWatch alarms: one per dead-letter queue, one for search reindex errors, and four for analytics delivery. They're on by default; AWS bills each alarm, so stages nobody watches can use `alarms: $app.stage === 'production'`. The alarm topic is still created.

  Names that didn't match the rest:

  - **DLQ alarms** are named after their queue, `<dlq name>-alarm`, so Core's are `shop-prod-core-mutual-dlq-alarm` instead of `shop-prod-mutual-dlq-alarm`. A `QFunction` with default names keeps `shop-prod-send-email-dlq-alarm`.
  - **The replicator** is `shop-prod-core-replicator`, not `shop-prod-core-core-replicator`.
  - **The API access-log groups** are `/aws/vendedlogs/apis/shop-prod-core-api` and `…-core-websocket` on new stages. Existing stages keep theirs, and their logs.
  - **The analytics alarms** include the app and stage, `shop-prod-core-analytics-dlq` instead of `core-analytics-dlq`. Two stages with analytics in one account and region were overwriting each other's alarms.

  On existing stages, the renamed alarms and the replicator function are replaced on the next deploy.

## 4.7.0-dev.4

### Minor Changes

- 6450a7d: Core's remaining resources get readable names with the `<app>-<stage>-<id>` prefix: the API (`shop-prod-core-api`), the event bus (`shop-prod-core-bus`) and its rules (`shop-prod-core-mutual-rule`, …), the alarm topic (`shop-prod-core-alarms`), and, when enabled, the WebSocket API (`shop-prod-core-websocket`) and its functions (`shop-prod-core-ws-connect`, …).

  On existing stages:

  - **The APIs are renamed in place.** Their URLs don't change.
  - **The bus and its rules are replaced.** Rules added to the bus outside the SST config aren't recreated.
  - **The alarm topic keeps its name.** SNS can't rename a topic, and a new one would drop the subscriptions added to receive alarms.
  - **The WebSocket functions are replaced** under the new names.

## 4.7.0-dev.3

### Minor Changes

- 794daee: `QFunction` names its resources the way Core does: `new QFunction('send-email', …)` in app `shop` on stage `prod` creates `shop-prod-send-email-queue`, `shop-prod-send-email-dlq` and `shop-prod-send-email-processor`. Pass `name`, `queueName` or `dlqName` to choose your own. A default name longer than AWS allows (64 characters for a function, 80 for a queue) falls back to SST's generated name.

  A `QFunction` deployed before this had generated names. On its next deploy, its queues and function are replaced under the new names. Messages still in the old queues are deleted with them, so redrive or clear the dead-letter queue first. The function keeps logging to its existing log group.

  The SST docs gain "Naming your own resources", on naming the other SST components an app adds, and what to check before renaming one that already exists.

## 4.7.0-dev.2

### Minor Changes

- d89c699: Add `monorise devtool`, a local entity dashboard that discovers project entity
  configs and supports listing, pagination, configured search, create, update,
  and delete operations. Browse configured tag indexes with group, prefix, and
  range filters, and inspect an entity's mutual relationships in either direction.
  Mutual relationships can be created, updated, and deleted with schema-aware
  mutual data templates. Entity schema references identify unique fields and
  scroll independently from the JSON editor. API requests pass through a
  restricted local proxy so configured API keys remain in the Node process
  instead of the browser. Discover deployed SST stages and their Monorise API
  Gateway URLs, and switch between each stage's scoped API keys by policy and
  fingerprint. The devtool defaults to the browser-safe port `6767`.

## 4.7.0-dev.1

### Minor Changes

- cc0e9d8: Core's resources share one prefix, `<app>-<stage>-<id>`, app first as in SST's generated names, so a stage's resources sort together: `shop-prod-core-table`, `shop-prod-core-mutual-queue`, `shop-prod-core-mutual-dlq`, `shop-prod-core-replicator-dlq`, `shop-prod-core-app-handler`. Before, the table and queues had generated names such as `shop-prod-corecoretableTable-abcdefgh`, and the functions were named `prod-shop-core-…`.

  - **New stages** get the new names.
  - **Existing stages keep their table.** AWS can't rename a table, and a new name would replace it with an empty one.
  - **Existing stages' queues are replaced** with new ones under the new names on the next deploy. Messages still in the old queues are deleted with them: redrive or clear the dead-letter queues first, and deploy while the app is quiet.
  - **Existing stages' functions are replaced** under the new names, and keep logging to their existing log groups. If an entity uses `search`, the search index is rebuilt once. Core's dashboard and `QFunction`'s DLQ alarm are renamed the same way.

  `QFunction` accepts `queueName` and `dlqName`. Without them, its queues keep SST's generated names.

## 4.7.0-dev.0

### Minor Changes

- The dev pre-releases now include everything released from main up to base 4.8.0 and core 4.11.0: indexed search, warnings instead of failures for removed analytics fields, mutual traces behind `MONORISE_DEBUG`, and the CloudWatch dashboard off by default. API key search checks now cover an entity's indexed `search` fields, not only `searchableFields`. Base, cli and sst stay a minor above main's releases, since dev adds API key policies, the proxy template and the `default` policy placeholder on top of them.

## 4.6.0-dev.0

### Minor Changes

- 2b0c3aa: Add the built-in `default` API key policy: keys you can narrow later without changing them. Keys under `default` in `API_KEYS` can do everything `full` can until the project defines a policy named `default`; from then on they get exactly what it grants. The SST placeholder for `API_KEYS` is now `{"default": ["secret1", "secret2"]}`, and `monorise init` scaffolds `monorise/api-keys.ts` and points `apiKeys` at it. The array form still gives every key `full`, unchanged.

## 4.6.0

### Minor Changes

- 2d36c4b: Indexed search: entities can now be searched by word without reading every entity of the type. Set `search` on an entity config instead of `searchableFields`:

  ```ts
  search: {
    fields: [{ field: 'name' }, { field: 'email' }],
  },
  ```

  Each field is split into words on spaces and symbols, and each word is stored as a copy of the entity. `?query=john doe` then reads only the copies under its longest word, instead of every entity.

  - **Matching.** Plain words match from the start of a word, in any order (`jo do` finds "John Doe"). Quoted text (`"john doe"`) and text joined by symbols (`jane@mail.com`) must also appear exactly. Matching mid-word ("lumbing" in "plumbing") isn't supported.
  - **Settings.** `maxWords` (default 8) caps the words indexed per entity, and `ignoreWords` (default `DEFAULT_IGNORE_WORDS`, also known as stop words) lists words that are never indexed. Both can also be set for every entity under `search` in `monorise.config.ts`; an entity's own setting replaces the global one.
  - **Cost.** Every update of an entity writes up to `maxWords` extra items, whichever field changed, because the replication processor keeps each copy current.
  - **Rollout.** On deploy, a new reindex function builds the index for existing entities whenever an entity's search config changes. Until it finishes, queries on that type scan every entity, with the same results. A part that fails is retried twice; after that the build stops and a CloudWatch alarm notifies the Monorise alarm topic.
  - **Response.** For `search` types, `filteredCount` is the number of matches and there's no `totalCount`: counting every entity would take the scan the index avoids.

  **Nothing changes for existing projects.** `searchableFields` keeps scanning every entity as before. It now also handles array and number fields, which used to make every search on the type fail.

  **React.** `useEntities` search results now follow the latest query only, even when an earlier search answers last; before, a search sent while another was in flight was handed the earlier query's results. A failed search no longer blocks later ones. For entities that use `search`, a query without a word of two or more letters shows the list without a request. A search result older than the client's copy of an entity no longer overwrites it, and results show edits to entities in them and drop deleted ones.

  `@monorise/core` now uses search helpers from `@monorise/base` at runtime, so upgrade the two together.

### Patch Changes

- 33fb123: The built-in CloudWatch dashboard is now disabled by default, because each dashboard adds cost. Set `cloudwatchDashboard: { enabled: true }` to keep it, for example `cloudwatchDashboard: { enabled: $app.stage === 'production' }`. **Breaking:** stages that relied on the old default will have their dashboard destroyed on the next deploy unless they opt in.

## 4.5.0

### Minor Changes

- 2610ad5: Add an optional WebSocket layer for real-time entity and mutual updates, plus graph-aware entity feed subscriptions.

  Opt in with `webSocket: { enabled: true }` on `MonoriseCore`; projects that leave it off are unaffected. Mutations continue to go over HTTP, so authorization stays a per-write check and callers keep cache invalidation for free; the socket carries reads only.

  ### WebSocket layer

  - Lambda handlers for `$connect`, `$disconnect`, `$default` and broadcast
  - SST `MonoriseCore` gains a `webSocket` option that provisions an API Gateway WebSocket API
  - DynamoDB Streams drive broadcast of entity and mutual changes
  - CLI generates the WebSocket handler re-exports in `handle.ts`
  - React hooks `useEntitySocket`, `useMutualSocket` and `useEphemeralSocket`, with exponential-backoff reconnect and auto-refetch on reconnect so events missed while disconnected are not lost
  - Subscriptions are keyed by entity TYPE rather than entity id, which bounds connection-table growth

  ### Entity feed subscriptions

  `broadcastToFeedSubscribers()` resolves recipients by walking the changed entity's mutual relationships plus the entity itself, so a client subscribed to one subject also receives changes to entities connected to it without subscribing to each one. `useEntityFeed` routes those broadcasts into the stores, so components using the existing hooks update with no extra wiring.

  Two behaviours worth knowing when adopting this:

  - `feedTypes` are resolved transitively through the mutual config graph. Deriving them from the subject's own `mutualFields` alone misses any type whose edge is declared on the other side of the relationship, and the failure is silent: the socket connects and then delivers nothing.
  - A shared entity id does not imply feed reachability. Two entities sharing an id are still unrelated for fan-out; a mutual is required.

  Broadcast subscriber queries use `ConsistentRead`, since an eventually-consistent read here drops recipients, and `$disconnect` clears every subscription record for the connection via the R1 GSI.

  ### Ticket-based auth

  The browser WebSocket API cannot set headers, which usually leaves a token in the query string or an unauthenticated connect. Instead, `POST /ws/ticket/:entityType/:entityId` issues a short-lived (30 minute), one-time, DynamoDB-stored ticket. `$connect` accepts ticket auth alongside token auth and creates the feed subscription on connect. `@monorise/proxy` exports `generateWebSocketTicket()` so a server-side proxy can mint one for a client that must not hold a long-lived credential.

  ### Fixes

  - `baseSchema` is now always included in `FinalSchemaType`
  - The `sst` peer dependency is loosened from an exact `4.7.3` to `^4.7.3`

  ### No change to DynamoDB TTL

  Calling this out because an earlier revision of this branch did change it: `SingleTable` still hardcodes the TTL attribute as `expiresAt`, and neither it nor `MonoriseCore` accepts a `ttl`/`tableTtl` argument. That is unchanged behaviour, not a new constraint -- monorise's own internals (mutual and tag locks, entity-level TTL, analytics executions) all write that attribute name, so it cannot be configurable.

  ### Note on fan-out cost

  Fan-out is proportional to the changed entity's mutual degree, so an entity whose per-update payload grows with the number of related records produces frames that grow with it. The fix is schema-side: split frequently-updated fields onto their own entity so each update touches a small, flat record.

  ### Moved exports

  `WebSocketManager` and `OptimisticEngine` now live in `@monorise/react` rather than `@monorise/core`:

  ```typescript
  // Before
  import { WebSocketManager } from "@monorise/core";

  // After
  import { WebSocketManager } from "@monorise/react";
  ```

  This is a breaking move for anyone importing either symbol from `@monorise/core`. It is released as a minor deliberately: the WebSocket layer has no consumers on these exports yet, so spending a major on relocating them buys nothing.

## 4.4.0

### Minor Changes

- 2966137: Add link prop to MonoriseCoreArgs to forward extra SST links to the app handler Lambda

## 4.3.0

### Minor Changes

- 837c455: Add opt-in Athena analytics with schema-generated entity and mutual datasets, durable history, daily current-state materialization, point-in-time backfill, named query API, deployment-managed views, and scheduled Iceberg models.

## 4.2.0

### Minor Changes

- 2060848: Add a `cloudwatchLogRetention` option to configure log retention for Monorise core Lambda functions.
- 07842ff: Add a `cloudwatchDashboard` option to make the built-in CloudWatch dashboard toggleable. Set `cloudwatchDashboard: { enabled: false }` to skip creating the dashboard — useful for test and personal stages where the dashboard would only add cost. Defaults to enabled, so existing stages are unaffected. Note: disabling it on a stage where the dashboard already exists will destroy the dashboard on the next deploy.

## 4.1.0

### Minor Changes

- 9d175ef: `SingleTable`/`MonoriseCore` now always use `expiresAt` as the DynamoDB TTL attribute name and no longer accept `ttl`/`tableTtl` args. This was previously user-configurable, but the codebase already hardcodes `expiresAt` internally (mutual/tag locks, and now entity TTL), so a mismatched or unset value silently left TTL disabled.

  Remove `ttl`/`tableTtl` from your sst config — the table will always use `expiresAt`. If you're importing an existing table via `fromTableName`, make sure its TTL attribute is named `expiresAt`.

## 4.0.2

### Patch Changes

- 9569501: feat(sst): support reusing existing DynamoDB table in SingleTable

## 4.0.1

### Patch Changes

- 9e351bc: Loosen sst peer dependency from exact `4.7.3` to `^4.7.3` to allow newer minor/patch versions.

## 4.0.0

### Major Changes

- e6a935f: Upgrade to SST v4

  - Bumped `sst` peer dependency from `^3.16.3` to `4.7.3`
  - Fixed internal type leak in `QFunction` that referenced `.sst/platform` paths
  - Updated `examples/basic` to use SST v4 and the unified `monorise` package
  - Added migration guide at `docs/MIGRATE-SST-V4.md`

## 3.1.0

### Minor Changes

- e7ca0ff: Add built-in CloudWatch dashboard to MonoriseCore with per-function metrics and DLQ monitoring

### Patch Changes

- 5e8d320: Unified monorise package

## 3.0.0

### Major Changes

- 70c31c7: Bump to v3

## 2.0.0

### Major Changes

- Bump version

## 1.0.0

### Major Changes

- Release v3.0.0 - Major stable release
- 54beb03: monorise to support sst v3

### Patch Changes

- 851de3f: adding missing permission for mutual processor
- a83462f: update:

  - sst: support `configRoot`
  - sst: piggyback fix tsconfig.json indefinite loop when build
  - sst: comment out unused send alarm handler
  - cli: support `--config-root`
  - cli: piggyback fix tsconfig.json indefinite loop when build

## 1.0.0-dev.2

### Patch Changes

- a83462f: update:

  - sst: support `configRoot`
  - sst: piggyback fix tsconfig.json indefinite loop when build
  - sst: comment out unused send alarm handler
  - cli: support `--config-root`
  - cli: piggyback fix tsconfig.json indefinite loop when build

## 1.0.0-dev.1

### Patch Changes

- 851de3f: adding missing permission for mutual processor

## 1.0.0-dev.0

### Major Changes

- 54beb03: monorise to support sst v3
