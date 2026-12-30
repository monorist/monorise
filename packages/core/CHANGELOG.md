# @monorise/core

## 5.0.0-dev.22

### Patch Changes

- 083971d: - **Replication retries conflicting updates at once.** When a transaction was writing a copy that the replication processor had to update, the whole stream record failed and waited for Lambda to retry it. The update is now tried again, up to twice, before the record fails.
  - **Its error says what failed.** `REPLICATION_ERROR` is logged with the DynamoDB error behind it.
  - **The codemod's import alias.** In a file with its own `mutual`, the helper is imported as `mutualOf`, not `mutualField`, which is also the name of a tree's setting.

## 5.0.0-dev.21

### Major Changes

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

## 5.0.0-dev.20

### Minor Changes

- d8bacfa: A relationship now says which version of the related entity its `data` is, so a client can tell whether that copy is newer than one it already has.

  **Core.** Relationship rows store `dataUpdatedAt`: the related entity's `updatedAt` when its data was copied. Every write of the copy sets it: creating the link (through the API, the relationship processor or a transaction, including for an entity the same transaction creates), bringing a new link up to date after the entity changed while it was being written, and the replicator's refresh after a change to the entity. Relationship reads (get, list, create) and WebSocket `mutual.*` messages return it. The row's own `updatedAt` and `mutualUpdatedAt` work as before, so link creates, deletes and their ordering are unchanged. The replicator sets `dataUpdatedAt` on all of an entity's copies, so list, tag, unique-value, email and search rows store it too; it adds a few bytes to each, and isn't returned by those reads.

  **React.** A relationship record with `dataUpdatedAt` counts as a server copy of its entity at that version, from `useMutuals`, `useMutual`, `getMutual`, `useMutualSocket` and `useEntityFeed`. A newer copy replaces the cached entity, and an older one leaves it and gives way to the newer data in the relationship list too. A live update changes only an entity already cached. Such a copy doesn't count as a read of the entity for `refetchAfterMs`, as before. `getMutual` no longer puts an entity deleted a moment ago back in the cache, as relationship lists already didn't.

  Relationships written before this have no `dataUpdatedAt` until their copy is next written, and behave as before: they aren't remembered as copies, and a live update for one doesn't change the cached entity. No migration is needed. While an older Core still runs, during the deploy or after a rollback, its replicator refreshes copies without changing `dataUpdatedAt`, which then names an older version than the data: a client can take such a copy as older than it is, never as newer.

- bcb2858: A taken unique value names its field in a new `details` object, so a client can mark the field without reading the message.

  - Core: `409 UNIQUE_VALUE_EXISTS` answers `details: { field }` on create, update and upsert. In a transaction it answers `details: { field, operationIndex }`. `code`, `message` and the top-level `operationIndex` are unchanged, so a client that ignores `details` sees no change.
  - `details` names the field, never its value. Errors without details answer as before, with no `details` key.
  - `StandardError` takes an optional, typed `details` (`StandardErrorDetails`) as its fifth constructor argument and includes it in `toJSON()`. In-process callers can read `err.details.field` instead of parsing `err.context`.
  - React: `RequestError` and a hook's `error` (`ApplicationRequestError`) expose the response's `details` when it has them, typed as `RequestErrorDetails`, which is exported. A validation error's `details` (zod's `formErrors` and `fieldErrors`) is exposed the same way. `data` still holds the whole body.

### Patch Changes

- 8ff6c82: A DynamoDB error in the WebSocket broadcast function no longer drops live updates.

  - The broadcast function's DynamoDB client makes up to 6 attempts with exponential backoff, not the SDK's default of 3. The API and the `$connect`, `$disconnect` and `$default` functions keep the default.
  - A change that still fails because of AWS or the network (a 5xx, throttling, a timeout or a dropped connection) is reported in `batchItemFailures`, and Lambda runs it again. Before, the function logged the error and moved on, so the stream counted that change as delivered and no open connection got it.
  - A change that fails for any other reason, such as data that can't be read, is still logged as `Error broadcasting:` and skipped. A relationship change whose data couldn't be read used to fail the whole invocation, so Lambda ran the batch again; it's now skipped like the rest.
  - In a batch, a failed read of the live feeds that follow a type is read again for the next change of that type. Before, the failure was kept, so every later change of that type failed with it.
  - `MonoriseCore`'s broadcast stream subscription now has `ReportBatchItemFailures`. It retries a failing change up to 3 times (once before), and gives up on a change once it's 5 minutes old, since a stuck change holds up the broadcasts after it on its shard. A change it gives up on goes to a new dead-letter queue, `<app>-<stage>-<id>-ws-broadcast-dlq`, which keeps messages for a day. Unless `alarms` is `false`, an alarm fires for each minute in which a change goes there, and clears on its own.

  Delivery is at least once: when Lambda runs a change again, it also runs the changes after it in the same batch, so a connection can get a change more than once, up to 4 times. Each message has a new `id`. A retry can also send an older change after a newer one: a deleted item can show again for a moment, until its delete arrives again. The React hooks handle a repeat; a client of your own should accept one.

- 2c5bbdf: An update that moves an entity's expiry now moves it on the entity's copies too. For an entity type with `ttl`, the list row, unique-value rows, email row and search rows each carry `expiresAt`, but the replication processor copied only the new data, so they kept the expiry from when they were written. When a sliding expiry pushed the entity's `expiresAt` later, DynamoDB deleted the copies first, while the entity still existed: it dropped out of lists and search, its unique values were freed for another entity to claim, and its email no longer found it and could be registered again.

  The replication processor now sets the entity's `expiresAt` on those copies, or removes it when the entity has none, in the same conditional write that copies the data, so an older change replicated late can't move it back. It costs no extra reads. For a type with email login, it also finds the email row by key, as it does the list and unique-value rows, so a change made right after the create reaches it before the replication index lists it. If the email has changed since the create, that key names no row, and the write's condition fails without writing. The entity's rows under related entities and its tag rows are unchanged: on a relationship's row, `expiresAt` marks the relationship deleted.

  Copies written before this change get the entity's current expiry the next time the entity is updated; nothing backfills them. A copy that DynamoDB has already deleted isn't written again.

- f0bef1f: The WebSocket broadcaster no longer keeps fanning out changes of a type that no open connection's feed follows any more. A broadcast learned which feeds a change could reach from feed notes, which each connect renews for 2 hours and 5 minutes and nothing removes early. So after an app dropped a type from its tickets' `feedTypes`, every change of that type still read the changed entity's relationships and each related feed's subscriptions for up to 2 hours, with no connection wanting it; on a channel with a few hundred members this backed broadcasts up by 20–36 seconds. A connect now also writes one small follower row per feed type, which its disconnect, closing its subscriber's connections, or a connect refused by such a close removes. A broadcast checks for a follower row before each noted feed type's fan-out, so a dropped type stops costing one once the last connection whose ticket had it closes: within about 30 minutes for clients that renew their tickets. A note that may stand for a connection opened before the upgrade, which has no follower row, is followed without the check until that connection can no longer be open.
- 8c22434: An entity deleted and then created again under the same id keeps its copies. The replication processor can clean up after the delete late, when it retries the delete's record, or the record of an earlier change in the same batch. It used to delete the new entity's list, unique-value, email, search, tag and relationship rows as well, so a unique value could be taken twice. It now reads the entity under the id with one strongly consistent read per deleted entity. When there is one, it keeps that entity's rows: each copy holds the `createdAt` of the entity it was written for, and is compared with it exactly. A tag's row under its entity now carries that `createdAt` too.

  The tag and relationship processors no longer take rows the deleted entity left as the new entity's. A tag row keeps the `createdAt` of the entity it was written for, and a relationship's rows now keep the `createdAt` of both its entities. A row whose value differs from the entity's counts as absent, so a tag or link the entity still has is written again. A link written again replaces the deleted entity's relationship, and that relationship's own item is deleted in the same transaction. The tag processor now reads an entity's tag rows strongly consistently. A lagging read can return the deleted entity. So the relationship processor reads the entity again, strongly consistently, only before it counts a link as stale. A new link keeps the `createdAt` its entities were read with. The strongly consistent reads already made after the link is written correct that value if needed, retrying a few times. So keeping or adding links costs no more reads than before. A link made in the same transaction as one of its entities keeps that entity's `createdAt` too. The clean-up after a delete keeps a link under a related entity that holds the new entity's `createdAt`, whenever the link was made. Tag rows and links written before this release have no such value and count as the entity's, as before, so they are never rewritten. The trade-off: if an entity is deleted while it still has such rows and is created again under its id, those rows aren't protected.

  A unique-value row written by an update now matches the entity once replication catches up, even when another write committed while the update ran. Before, the row could keep the entity as it was before that write, at the same `updatedAt`, so a field the other write set to `null` was missing from it. Replication now rewrites the row of each value an update brought, which costs one write per changed unique value.

- c517475: An entity created in a transaction now gets the expiry its type's `ttl.processor` gives it, as a plain create does. Before, a transaction's `createEntity` stored no `expiresAt` on the entity or on its list, unique-value and email rows, so the entity never expired. A transaction's `updateEntity` now recomputes the expiry too, from the stored data merged with the change, as a plain update does. When `processor` returns `undefined`, the stored expiry is left as it is. An adjustment still doesn't call `processor`, on its own or in a transaction.

  Entities created in a transaction before this release still have no `expiresAt`, and nothing backfills them. To give one its expiry, update it (any update calls `processor`), or delete it.

- a212921: Updating an entity to give a unique field its first value, or a value where it held null, no longer deletes a row keyed `UNIQUE#<field>#undefined` or `UNIQUE#<field>#null`. No such row exists, but each such update paid a write for it, and every one of them for an entity type wrote that same key. That made a hot partition, and two unrelated updates at the same moment could cancel each other (`TransactionConflict`), costing retries or a `TRANSACTION_CONFLICT` error. An update now releases the old value only when it is a string, as deleting an entity already does. The new value is claimed as before, and changing an existing value still releases the old one.
- 330daeb: An upsert (`PUT /entity/:entityType/:entityId`) now validates, stores and tags an entity as create and update do.

  - **Tags.** An upsert sends only `entity-upserted`, and the tag processor didn't take it, so an upserted entity's tags were never written or moved. The tag processor's rule now takes `entity-upserted` too, and the event carries `hasTags`, so the rule skips it for types without tags, as it does `entity-created` and `entity-updated`. Upsert still sends no `entity-created` or `entity-updated`, so your own rules on those see no new events. Deploy to update the rule. Nothing backfills tags: an entity last written by an upsert before the deploy has no tags until its next write.
  - **`effect`.** The body is now checked against the type's merged schema, `effect` included, as a create's is. That applies whether the upsert creates the entity or overwrites it. On an overwrite, a relationship that `createMutualSchema` requires is still not required. A body the `effect` refuses answers `400 API_VALIDATION_ERROR`, and nothing is written. So does a body the `effect` throws on, such as an overwrite that leaves out a relationship the `effect` reads without checking it's there: write the check to allow the field to be missing.
  - **Fields only `baseSchema` names.** For a type with a `createSchema`, an upsert dropped the fields that only `baseSchema` names, so they were never stored, though `PATCH` stores them. It now keeps them, both when it creates the entity and when it overwrites it. As in `PATCH`, one the body leaves out keeps its stored value: its `.default()` isn't written. A field no schema names is still dropped.

  Changes to what an upsert accepts, each matching what create already enforces:

  - An invalid value in a field only `baseSchema` names now refuses the whole upsert with `400 API_VALIDATION_ERROR`. Before, the field was dropped and the rest written.
  - If `baseSchema` isn't `.partial()`, the fields it requires that `createSchema` leaves out are now required on every upsert, overwrites included.

- f43bd86: Core's WebSocket message handler no longer answers 500 when the sender disconnects before it replies. When a subscribe or unsubscribe ack, or a pong, gets 410 (`GoneException`), the handler now returns as usual instead of throwing and logging "Error handling message: GoneException". It deletes nothing then: `$disconnect` still removes the connection's rows. Any other failure to send a reply still answers 500.

  A frame that's valid JSON but not an object, such as `null`, a string or an array, now gets 400 "Invalid message". Before, `null` answered 500, and the others 400 "Unknown action".

## 5.0.0-dev.19

### Minor Changes

- 2e9c8e5: - **`entity-deleted` events carry the entity's last `data`**, so a consumer can tell, say, which parent a deleted record belonged to. It's the whole entity, as in `entity-created`. WebSocket messages don't carry it. A `deleteEntity` in a transaction now always reads the entity first. There, and for types with unique fields, a change made between that read and the delete can be missing from the data.
  - **Alarms say when they clear.** Every alarm of Core and `QFunction` now notifies the alarm topic on returning to OK too. For the alarms that count failures, OK means no new ones, not that the failed work was redone. A dead-letter queue's alarm keeps its state while SQS reports nothing. **On the first deploy after upgrading**, each alarm that had no data, typical of an unused dead-letter queue's, can send one OK, then or when its first data arrives.
  - **A relationship made through the API or a transaction whose entity was deleted while it was being linked** is removed at once, and no longer announced as created: no `MUTUAL_CREATED` event, and no events for its `asEntity` entity.
  - **`mutualRepository.listEntitiesByEntity` takes `ExpressionAttributeNames`**, so its `ProjectionExpression` can name fields under `data`.

### Patch Changes

- 7bcaab6: Two requests that answered 500 now answer as they should, and upsert checks emails as create does.

  - **Upsert of a type with no relationships.** `PUT /entity/:entityType/:entityId` refused every entity type without a `mutual` block, answering 500 `INVALID_ENTITY_TYPE` even to a valid body. It now validates and writes the entity's fields, as it does for types with relationships, and answers 400 `API_VALIDATION_ERROR` to an invalid body.
  - **Upsert of an email-auth type checks the email.** When an upsert creates an entity of a type with email auth, an email another entity of that type already holds is refused with 400 `EMAIL_EXISTS`, as `POST /entity/:entityType` already does. Before, the upsert created a second holder of the email.
  - **Updating a relationship that isn't there.** `PATCH /mutual/:byEntityType/:byEntityId/:entityType/:entityId` on a link that never existed, or was removed, answered 500 `MUTUAL_IS_UNDEFINED`. It now answers `MUTUAL_NOT_FOUND`, as `DELETE` on the same path already does.

- 09457c1: An upsert no longer removes the relationships its body leaves out. `PUT /entity/:entityType/:entityId` sent a relationship event for every relationship field of the type, including fields the body didn't name, and the relationship processor took each missing list as empty: a `PUT` that only renamed an entity removed all its links. It now sends events only for the fields the body names, so an empty list still removes a field's links. That includes a field whose schema fills in a default, such as `.default([])`: a body that leaves it out no longer resets its links to the default. It also applies a field's `toMutualIds`, as they do.
- 3c5b214: A WebSocket connection no longer loses its live updates when a broadcast reaches it while it's still opening. API Gateway opens a connection only once its `$connect` handler returns, and a broadcast that picked the connection in between got 410, as for a connection that's gone. The broadcaster then deleted the connection's subscription, so the socket opened with no feed: ephemeral messages still arrived, but record updates never did, until it reconnected. Under load this hit about 3% of new connections. A 410 within 30 seconds of a subscription being written no longer deletes it; a connection that really never opened has its subscription removed by a later 410, and its other rows by their expiry.
- 58e3ff4: Core's WebSocket message handler no longer breaks after about 170 messages. It, the broadcaster, and closing a subscriber's connections (from the API) each created a new API Gateway management client per call and never closed it. Each client keeps its own HTTP agent and sockets, so a long-lived Lambda sandbox ran out after about 170 messages (`getaddrinfo EBUSY`) and failed most messages, typing, presence and other ephemeral messages included, until AWS recycled it. They now share one client per endpoint for the sandbox's life.
- 37e4f9c: Bad input that an app's own code refuses with another version of zod than Core's now answers `400 API_VALIDATION_ERROR` with the fields refused, when writing an entity or a mutual and in a transaction. Before, it answered 500 for `zod/v4-mini` and `zod/v4/core`, and, when upserting an entity or creating or updating a mutual, for any zod but Core's own.

  - Adjusting an entity now answers 400 for any zod error, Core's own version included, as an adjustment in a transaction already did. One can come from an adjustment condition.
  - A refused field named `constructor`, `toString`, `hasOwnProperty` or `__proto__` now answers 400 too, instead of 500.

## 5.0.0-dev.18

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

## 5.0.0-dev.17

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

- a80c712: A transaction's errors say which operation they refuse.

  - **`operationIndex`.** When Core refuses one operation of `POST /transaction`, such as for an invalid condition, ID, payload or adjustment, or a unique value that's taken, the answer names it, counted from 0. In-process callers find it on the error. If several are refused, it names one of them.
  - **An operation that isn't an object,** such as `null`, answers `400 TRANSACTION_INVALID_OPERATION`. It answered 500.
  - **Analytics models.** A model whose `schedule` isn't `rate(...)`, `cron(...)` or `at(...)`, which is all AWS takes, now fails before anything is deployed, with an error that names the model.
  - **Devtool.** It reads fields through Zod 4 wrappers such as `lazy`.
  - **Proxy.** The examples in its doc comments use neutral names.

- fb1d253: An upsert (`PUT /entity/:entityType/:entityId`) that sends `$condition` or `$where` now answers `400 API_VALIDATION_ERROR`. An upsert takes no condition, and before, it ignored the key and wrote anyway. To write conditionally, update the entity with `PATCH`.
- 0da1e44: Core's logs no longer show the full message of a validation error from `zod/v4-mini` or `zod/v4/core`, which can quote the values it refused. They name the field and the kind of problem, as they already do for other Zod errors.

## 5.0.0-dev.16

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

- 44b80fa: A WebSocket ticket can name an API key policy, and its connection receives only what that policy can read.

  Live updates carry every field of a record, even those a policy hides over HTTP. Pass `policy` to `generateWebSocketTicket` to leave out the fields, entity types and relationships the policy can't read. Without `feedTypes`, such a feed also follows only the types it can read. `generateWebSocketTicket` throws if Core doesn't apply the policy, so deploy this version of Core before you pass one. Tickets without a `policy` work as before.

### Patch Changes

- e7d3682: `adjustEntity` follows the entity's schema, on its own and in a transaction.

  - An adjustment of a field the schema doesn't declare, of a field that isn't a number, or by a fraction of an `.int()` field is refused with `400 INVALID_ADJUSTMENT`. A schema with `.passthrough()` still takes undeclared fields.
  - An adjustment that would take a field past its `.min()` or `.max()` is refused with `409`, checked atomically with the write. Only the limit it moves towards counts, so a value already outside can be brought back.
  - For a union, the result must be within one of its number types, wherever the value was before. `.int()` is checked on the adjustment, not on the value already stored. Other rules, such as `.multipleOf()`, `.refine()` and `finalSchema`, aren't checked.
  - Adjusting a field named `zero`, `stampType` or `updatedAt` works. The names clashed with the update's own values, so it changed nothing or failed.

  Before, neither was checked. If you adjust a field your entity config doesn't declare, declare it as a `z.number()`.

- eeaf5a3: Three small Core fixes.

  - **A malformed body answers 400, not 500.** Every route that reads a body answers `API_VALIDATION_ERROR` to one that is empty, isn't valid JSON, or isn't a JSON object, as `POST /transaction` did for malformed JSON. The ticket route still takes a request without a body.
  - **A condition compares each field with its own value.** Fields whose names overlap, such as `status` with `$eq` and a field called `status_eq`, shared one value, so the write was checked against the wrong one. Field names with a character that DynamoDB placeholders can't carry, such as `due-date`, now work in updates, conditions and `adjustmentConstraints`; they answered 500.
  - **A lock conflict's log says whose lock it was.** It keeps the lock row's key and version, which are made of types, an ID and a time.

  The placeholders in the expressions that `toUpdate` and `buildConditionExpression` return are now numbered (`#mr_f0`, `#where0`) instead of named after the field. Code that adds to those expressions should read the names and values they return.

  If you mount Core's routes with your own `onError`, return `err.getResponse()` for Hono's `HTTPException`: a bad body now arrives as one, from `POST /transaction` too.

- ccd2e10: Chain queries and transactions do no more reads than they need.

  - **Chain queries** read each entity of a hop once, however many paths lead to it. A chain that went back and forth between two types multiplied its reads at every hop. The result no longer repeats a relationship found by several paths. For an entity linked to several parents in a chain, `monorise/react` keeps one of those links, as before, but it may now be another one. A `chainEntityQuery` of more than 10 types answers 400.
  - **Transactions** of more than 100 operations, which DynamoDB can't commit, are refused before anything is read.
  - **`createProxyHandler`** refuses both with `400 BAD_REQUEST` before it runs any rule.

- 3549a87: A new tag row or relationship no longer keeps old data when an entity it copies changes while it's being written. The entity is read again after the write, and the copy is refreshed if the data moved on. If the entity was deleted meanwhile, the new tag row or relationship is removed. This costs one strongly consistent read when tags are added, and one for each entity of a new relationship.
- 400974d: Core checks the entity type on every route, and a scoped API key on every relationship a write makes.

  - **Entity types.** Every route that names an entity type answers 404 to one the project doesn't define. Before, only listings and creates did, so a route by ID could reach the table's internal items. Tag listings, WebSocket tickets, the hops of a `chainEntityQuery` and `?asEntity=` are checked too.
  - **Relationship fields of an `asEntity` entity.** When creating a relationship also creates an entity, and the `mutualData` sets that entity's own relationship fields, the key now needs create on those relationships. Without it, the request answers 403, or 404 if the policy doesn't list the related type.
  - **Two fields to the same type.** A relationship field is checked against its own `asEntity`, not that of another field to the same entity type.
  - **Hidden types.** `?asEntity=` naming a type the key's policy doesn't list answers 404, as an undefined type does, instead of a 403 that confirmed it exists. That holds for a policy with a `'*'` entry too, on every route and in transactions, and a 403 no longer names a hidden type.

  `full` keys, and policies that grant every relationship of the types they write, are affected only by the 404s.

- c8d97d6: Core's error logs no longer show an underlying error as `{}` or without its message. This affected errors kept in another error's `context`, and the processors' logs with `MONORISE_DEBUG` set. Both now include its name, message, first stack frames and causes. A failed replication or relationship event logs its context once instead of twice. Values that may be a user's data are still left out unless `MONORISE_DEBUG` is set.
- 997468c: A relationship event that names an entity which doesn't exist now finishes, instead of retrying into the mutual dead-letter queue and setting off its alarm. The event's other relationships are still made. An entity counts as missing only once a strongly consistent read misses it.

  Two things change with this:

  - A relationship to an entity that doesn't exist yet is skipped for good. Before, it was made if the entity was created before the event's retries ran out. Create the entity first, or both in one transaction.
  - A wrong ID in a relationship field no longer reaches the dead-letter queue. Look for the warning `Skipped relationships of an entity that does not exist` in the mutual processor's logs, which names the missing entity and the relationship field.

- f0e6e26: Core's error logs leave out the values of records and requests.

  They keep the IDs, field names, error messages, codes and stack frames that trace a failure, and show every other value as its type, such as `"email": "[string]"`. A failed request is logged by its route, such as `/core/entity/user/unique/email/:uniqueFieldValue`, and a unique clash without the value. A failed stream record is logged with its keys, except where a key is itself a value, as `UNIQUE#email#...` is. Set `MONORISE_DEBUG` to log the values, as for mutual traces. `[monorise] EVENT_NOT_SENT` still carries the event's payload, so a lost event can be sent again, but it's now logged once.

- 5655230: Relationships cost fewer index writes. Each relationship has a row under both of its entities, and every write to one also wrote the mutual replication index, where only a relationship's synthetic entity (`asEntity`) needs to be found. Those rows now stay out of that index: creating or updating a relationship writes two fewer index entries, and refreshing an entity's data under each related entity writes one fewer per relationship.

  There's no index migration, and nothing to run. Relationships written before the upgrade keep working, and leave the index as the entities they show next change.

  If you roll back to an earlier version after upgrading, deleting an entity can leave behind a relationship's row under that deleted entity, for relationships written or refreshed by this version. If that entity is then created again with the same ID, its relationships still list the old one, and linking the two again fails with `MUTUAL_EXISTS` until that row is deleted.

- 042632d: A create refuses an `entityId` that no route could read. An ID with a `/`, for example, could be created, but once deployed every request for it answered 404, and one with a `?` or `#` read another entity.

  `POST /entity/:entityType`, an upsert that creates and a transaction's `createEntity` now answer `400 INVALID_ENTITY_ID` to an ID that contains `/`, `\`, `?`, `#`, `%` or a control character, ends in a space, or is `.` or `..`. In-process callers get a `StandardError` with that code.

  **Upgrading:** if your app builds IDs from other values, such as URLs or file paths, encode them without these characters, for example with base64url. Entities that already have such an ID aren't changed, and in-process code can still read, update and delete them.

- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 5.0.0-dev.15

### Patch Changes

- ac756ea: An entity's `updatedAt` now follows commit order, so copies, relationship links and clients no longer keep a stale version.

  **The bug.** A write took its `updatedAt` from its Lambda's clock when it started. A write that started earlier could commit later: after a slower path (a strongly consistent read, a transaction moving unique values), or on a Lambda whose clock ran behind. The main item took its older stamp, and its `updatedAt` went backwards. Everything that keeps only the newer stamp then kept the version before it, until the entity changed again:

  - the replicator's copies (list, tag, unique-value, email and relationship copies), refreshed only with a later stamp;
  - relationship links, since the relationship processor uses the stamp as its event version;
  - clients' newer-copy checks.

  For example, a record published right after another write stayed listed as a draft.

  **The fix.** Every write to an entity's main item (update, adjust, upsert, and a transaction's update and adjust) now adds `attribute_not_exists(updatedAt) OR updatedAt < :stamp` to its condition, and asks for the stored item when a condition fails. A write that lost only on its stamp waits a moment at random, stamps 1ms past the stored one, and writes again. Stored stamps rise in commit order, so every existing comparison agrees with it, with no change to stored data. A unique value's row is stamped as the main item is, so later writes refresh it.

  No write fails where it didn't before. Under heavy contention on one entity, such as many concurrent adjustments to a counter, a write that still loses after five new stamps (a transaction: after two runs) is written without the stamp's condition, as before, and logs a warning. A stored `updatedAt` that isn't an ISO time never blocks a write. Creates, which have no stored stamp, are unchanged.

- 8b6721e: API key policies now check the same request the route acts on.

  - **Query parameters.** The route guards and the controllers read a parameter whose name is percent-encoded in different ways, so a scoped key's check could look at a different `query`, `chainEntityQuery` or `asEntity` than the one that ran. Both now read the first parameter whose decoded name matches.
  - **Transaction types and IDs.** An `entityType`, `byEntityType` or `entityId` that isn't a string, such as `["order"]`, is refused with 400 `INVALID_ENTITY_TYPE` or `TRANSACTION_INVALID_OPERATION`. So is an update, adjust or delete without an `entityId`. `POST /entity/:type` answers 400 `API_VALIDATION_ERROR` to an `entityId` that isn't a string.

  Requests that spell parameter names plainly and send string IDs, as `monorise/react` does, are unchanged.

- e1891a7: A relationship removed by one update of a field and added back by the next is no longer lost when the two run close together. The removal was recorded at the time it ran rather than the time of its update, so a newer update already waiting looked older than it, and its relationship was silently not created. Older updates, and those older than a direct `deleteMutual`, still can't bring a removed relationship back.
- fe9da89: An update of a relationship field no longer loses a relationship when another write touches it at the same moment. DynamoDB cancels one of the two writes, and the mutual processor took that for an out-of-date update: it reported success, and the relationship was never added or removed. The update is now retried, as it is after throttling, and goes to the dead-letter queue if it keeps failing. Updates that really are out of date are still skipped.
- 58a1055: Updating a relationship field no longer rewrites the relationships it doesn't change. Adding one relationship to an entity with 100 used to write all 101; now it writes the new one.

  - A relationship the update keeps is written only if its `mutualData` changes. Otherwise its `mutualUpdatedAt` stays as it was, and no `mutual.updated` live update is sent for it.
  - When both entity types have a field for the same relationship, nothing changes: kept relationships are still given the update's `mutualUpdatedAt`, so an older update from the other side that arrives late can't remove them.
  - The lock on an entity's relationships now remembers the last update it ran for 14 days after it's released, so an older update of the same field is skipped even if it's sent again from a dead-letter queue.

- 7db89bc: The replication processor no longer loses failed records, and runs far less often.

  - **Failed records are retried.** The processor reported records it couldn't replicate, but its stream subscription didn't tell Lambda to read that report, so the failed record and the rest of its batch were skipped, leaving copies stale. They're now retried up to 10 times, then sent to the replication dead-letter queue. A record that keeps failing holds up its stream shard until then.
  - **One failing record no longer stops the others in its batch** from being replicated.
  - **Entities with many copies replicate fully.** When an entity's copies took more than one page to list, the processor read the first page over and over until it timed out, and updated or deleted none of them.
  - **Only writes to entities and mutuals invoke it.** Writes to tags, locks and copies, including its own, used to invoke it just to be ignored.

  Upgrade both packages and redeploy. Copies that are already stale are corrected the next time their entity changes.

- 615aee8: When an entity or relationship changes several times in quick succession, the replication processor copies only its last state. Each change used to be written to every copy in turn, even when a newer one was already in the same batch of stream records: five edits to an entity with 100 copies cost 500 writes, and now cost 100. A change followed by a delete in the same batch isn't copied at all. The search index is still updated for every change.
- e4263ca: Search no longer keeps old data, or a deleted entity, when an entity changes twice in quick succession. The replication processor finds an entity's copies through an index that lags slightly, so it could miss a search row it had written a moment earlier: the row then kept the older data until the entity changed again, or stayed in the search index after the entity was deleted. It now works out the search rows' keys from the entity's words as well.
- 3a3c6f0: Small fixes.

  **Core**

  - **Conditions:** a field whose condition clause is `undefined` is now skipped without leaving its attribute name behind. DynamoDB refused that unused name. An operator compared with `undefined` (`{ $eq: undefined }`) is a 400 invalid condition instead of a 500 from the marshaller, and so is a clause with no known operator (a typo such as `$gtt`, `$in`, or an array), which DynamoDB refused as an unused name.
  - **Listings:** entity, tag and relationship listings read `limit` the same way: a whole number of zero or more, where 0, like none or an empty value, returns every item. Anything else, or a number above DynamoDB's largest (2³¹−1), is a 400. `limit=0` and `limit=abc` were 500s on the entity and tag listings, and `abc` on the relationship listing.
  - **Transactions:**
    - an update or adjust refuses a condition that isn't a condition name or `{ name, args }` (such as `''` or `null`), as the standalone routes do, instead of taking it for none;
    - a failed read-back after the commit is now logged with the entity's type and ID.
  - **Updates:** a key set to `undefined` in an update, such as a `mutualDataProcessor` result for a kept link, is left as it is, and the entity returned shows it unchanged. It used to fail the write.
  - **Tags:** a tag whose entries have no group can be listed with no group, query or range. It answered `INVALID_QUERY`.

  **Base**

  - Condition comparison operators (`$gt`, `$lt`, `$gte`, `$lte`) take strings, such as ISO times, as well as numbers.

  **React**

  - **`updateLocalEntity`** merges into the entity's data instead of replacing it, so a partial update keeps the other fields.
  - **Missing cache slice:** local and write actions no longer throw when the entity type has no cache slice yet: before `config()`, for a type the config doesn't name, or after an app empties `state.entity`.
  - **Mutation hooks:** a hook given its own `requestKey` reports that key's loading and error state, so two hooks for one record don't share an error. That key is also the request's deduplication key, as it was: concurrent calls with the same key share one request, so give each submission its own key when each must be sent.
  - **`useTaggedEntities`** reads again when only `customUrl` changes. A list read through another URL gets its own cache entry, and `updateLocalTaggedEntity` and `deleteLocalTaggedEntity` reach it as well as the default URL's.
  - **`useEntityByUniqueField`** shows the entity for a type with no cache slice yet.

- 494b079: The tag processor no longer runs for entity types without tags. Every create and update of any entity used to go through its queue and invoke it, just for it to find nothing to do.

  `entity-created` and `entity-updated` events now carry `hasTags`, and the tag processor's rule skips those with `hasTags: false`. An event without it, such as one your own code publishes, is still delivered. Other rules on the bus aren't affected.

## 5.0.0-dev.14

### Patch Changes

- 2d453af: A tag update no longer lags when another worker holds the entity's tag lock. Through a queue, such an event failed at once and SQS retried it after the visibility timeout, about 30 seconds. Delivered directly, it waited about 3 seconds and then fell to Lambda's retry a minute later, or two. Its tags stayed stale meanwhile, for example a record updated right after it was created stayed listed under its old value.

  Now a worker that finds the lock held marks it pending and finishes, with no wait and no retry. The holder releases with one conditional delete, which succeeds only if nothing is pending. A mark makes it fail, so the holder clears the mark, reads the entity again and writes its tags once more. A burst of updates costs the holder one extra pass per round of marks.

  A marked change then rides on the holder's event: if the holder fails, its retry, or a redrive from the dead-letter queue, reads the entity again. So a lock is marked only while it's live and held for another event:

  - **A redelivery of the holder's own event is retried, as before.** A queue can redeliver it while the first attempt still runs, and Lambda retries one whose attempt crashed. The lock names its event for this.
  - **A lock taken by an earlier version is never marked**, since its holder wouldn't see the mark, so a deploy is safe.
  - **A late worker tries to take or mark the lock up to 3 times**, for when a third worker takes it in between.
  - **The holder stops looping** after 5 passes, or when another pass may not fit in the time left, so a busy record doesn't time out a queue's batch. It fails its event, which reads the entity again.
  - **On any failure, the holder releases as before.**

  `TagRepository` gains `markLockPending`, `releaseLock` and `clearLockPending`, and `createLock` takes the `eventId` the lock is held for.

## 5.0.0-dev.13

### Minor Changes

- 2f660e4: Relationship reads can read the latest write, as entity gets can.

  - `GET /mutual/:by/:byId/:type/:id?latest=true` and `GET /mutual/:by/:byId/:type?latest=true` read strongly consistently, at twice the read capacity. A chain query with `?latest=true` reads every hop so. Use it for a check made right after a link was created, or a route that writes per-link values back from a list.
  - `MutualRepository.listEntitiesByEntity` takes `consistentRead`, as `getMutual` already did.
  - The mutual processor now lists a record's current links strongly consistently. It writes each kept link back with what the `mutualDataProcessor` makes of its stored copy, and an eventually consistent list could return a copy from before a direct `PATCH /mutual` made just before the field update, undoing it. This doubles that one query's read cost.
  - The proxy marks such a relationship `read` with `latest: true`, so a rule can see or limit it.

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

- 18f1bc5: A lookup by unique field can read the latest write. `GET /entity/:type/unique/:field/:value` reads the unique value's row, whose copy of the entity replication updates after each write, so a lookup right after an update returned the old data. With `?latest=true` it reads the row strongly consistently, then the entity the row points to, also strongly consistently: about four times the read capacity of a plain lookup. `EntityRepository.getEntityByUniqueField` takes `consistentRead` for the same. If the entity no longer holds the value (it moved between the two reads), the lookup answers 404. The proxy marks such a get with `latest: true`.

### Patch Changes

- 8dfd160: The mutual processor now runs an `asEntity` projection's create hook again when it retries a run that failed after creating the link. It saves the link and its projection in one transaction, then runs `afterCreateEntityHook` to send the projection's `ENTITY_CREATED` and relationship events. If that hook failed, the retry found the link already there and left it, so those events were never sent. Now, when a retry finds a kept `asEntity` link created at its own event's `publishedAt`, it reads the projection and runs the hook again. Only a retry can find that, since a successful run's lock makes later copies of the event skip. A run can also fail after the hook succeeds, so the projection's events can be sent twice, as events can be.
- 8442b7d: WebSocket events now carry a record as the HTTP API returns it. A broadcast sent the whole unmarshalled stream image as `payload.data`. That included the item's keys and index attributes (`PK`, `SK`, `R1PK`, `R2PK`…) and, for a relationship, `byData`, its copy of the other side's data. It now sends the entity's or relationship's public fields, the same `toJSON()` the HTTP API returns. The fields clients use (`entityType`, `entityId`, `data`, `mutualData`, the timestamps) are unchanged.
- bc6c259: The WebSocket feed fan-out no longer counts deleted relationships. Deleting a relationship gives its record an `expiresAt`, and DynamoDB's TTL removes the row up to about 48 hours later. The relationship lists and `getMutual` already leave such a record out, but `queryMutualConnectionsOfType` didn't. So everyone who had left a channel stayed a broadcast candidate, and kept receiving its changes if connected, until the row was removed. It also slowed every broadcast on a busy relationship. That query, and `queryMutualConnections`, now apply the same filter as the lists.
- ef71a07: A deleted relationship no longer comes back in live clients.

  - **Core:** deleting a relationship gives its record an `expiresAt` (DynamoDB removes it later), which the stream reports as a change, so the WebSocket broadcast sent it as `mutual.updated` with the record's data. It now sends a change that leaves a relationship record expiring as `mutual.deleted` with no data, as Core's reads already treat such a record as gone. A link revived from a delete is sent as `mutual.created`. The record's later removal still sends `mutual.deleted`, which changes nothing.
  - **React:** `useEntityFeed` and `useMutualSocket` stored any `mutual.created` or `mutual.updated` that had data, so about a second after `deleteMutual` the link was back in the store until the next refetch. They now take a link whose data carries `expiresAt` as deleted, which also covers servers from before this change.
  - **Behaviour change:** code listening to raw WebSocket messages sees a deleted relationship as `mutual.deleted` rather than `mutual.updated`.

- 1d5a5b4: A transaction's `adjustEntity` now applies the deprecated `adjustmentConstraints`, as the standalone adjust does. It ignored them: an adjust of `{ stock: -5 }` on stock 0 with constraint `min: 0` was refused standalone (409), but succeeded inside a transaction and left stock at -5. Both paths now share one resolver, so they refuse the same adjustments. The resolver also no longer sends an attribute name that no condition uses. Adjusting a field that has only a `min` upward, alongside a checked field, made DynamoDB refuse the request, and the standalone adjust answered 500.

## 5.0.0-dev.12

### Patch Changes

- bedcc91: `useEntityFeed` catches up on what it missed, and says when it stops reconnecting.

  - **Refills on every connect, the first included.** The server doesn't replay broadcasts. A change made while the ticket was fetched, just after a page loaded its lists, used to stay missing until a reload, because the feed refilled only after a reconnect. It now refills on the first connect too.
  - **Refills every list it updates.** It used to refill only lists keyed by its own entity. It now refills every loaded relationship list keyed by its entity or listing a type its ticket follows, such as a channel's messages for a feed that follows messages. Each refill is the same read as `useMutuals`' `refetch`, so links changed here a moment ago are kept.
  - **`onConnected({ isReconnect })`** runs on each connect, to refetch anything else the feed updates. New `refetchMutuals(byEntityType, entityType, byEntityId)` reads a relationship list again outside a component.
  - **Reconnects, then says when it stops.** A connection that never opened, or dropped soon after opening, got no retries. A ticket route that failed for about 7 seconds ended in `TICKET_FAILED` with no further tries. And a feed that stopped retrying set no error, so `isConnected` stayed false with no explanation. Now any failed attempt (the ticket route, a drop, a socket that never opened) is retried after 2, 4, 8, 16 and 32 seconds, and the count starts again once a connection stays up for 5 seconds. After five failures in a row it sets `error.code` to `'RECONNECT_GAVE_UP'`, with the last failure in the message. The new `reconnect()` tries again from a fresh count. `'TICKET_UNAUTHORIZED'` still stops at once.
  - **Behaviour change:** the feed no longer sets `'TICKET_FAILED'`. It retries, then sets `'RECONNECT_GAVE_UP'`. A failed ticket renewal while the socket is still open no longer sets `isConnected` to false: the socket keeps delivering, and the hook renews again a minute later.
  - **One connection per ticket refresh.** Replacing a connection with a fresh ticket no longer schedules a second reconnect.
  - **Core and proxy:** the ticket response includes `feedTypes`, the types the feed follows as given or resolved.
  - **Docs:** websocket.md describes which changes reach a feed: a record's own changes reach feeds of that record or of records linked to it, and everything else arrives through the copy on a link. It also says broadcasts aren't ordered across records, even ones from one transaction.

- 51790bd: A transaction's `adjustEntity` refuses a condition the entity doesn't define with `400 INVALID_CONDITION`, as the standalone adjust and a transaction's `updateEntity` already did. When the entity had no `adjustmentConditions`, the transaction dropped the condition and applied the adjustment unchecked, so a check the caller relied on, such as `hasStock`, never ran.

  **Behaviour change:** a transaction that sent a condition to such an entity used to succeed, and now fails with `400` and writes nothing. Remove the condition, or define `adjustmentConditions` for the entity.

## 5.0.0-dev.11

### Minor Changes

- 3848741: Named conditions can take args from the client. Declare a condition as `{ args, where }`: `args` is a zod object, and `where` gets the parsed args after its usual arguments, `(data, args)` for an update or `(data, adjustments, args)` for an adjustment. The client sends `$condition: { name, args }`, and a transaction entry sends `condition: { name, args }`. A plain name still works.

  ```ts
  updateConditions: {
    withinCapacity: {
      args: z.object({ max: z.number().int().min(0) }),
      where: (data, { max }) => ({ seatsTaken: { $lte: max } }),
    },
  },
  ```

  - Args are data. Only the condition's `where` turns them into an expression, so clients still can't send operators.
  - Missing args are checked as `{}`, so a condition whose args are all optional also accepts its bare name.
  - Args that fail the schema, and args sent to a condition that declares none, answer `400 INVALID_CONDITION`. A `$condition` that is neither a name nor `{ name, args }` answers `400 API_VALIDATION_ERROR`, as before.
  - React: `editEntity` payloads and `adjustEntity`'s `condition` option take the object form, and `NamedCondition` is exported. `transactional.adjustEntity` takes its condition in a new options argument, `tx.adjustEntity(type, id, { credits: -1 }, { condition })`, because a `$condition` among the amounts couldn't be typed. A `$condition` there is still read.
  - Proxy: an operation's `condition` is still the name. A condition sent with args also carries `conditionArgs`, as the client sent them, so rules can check them. A blank name, which Core refuses, now gives no condition, and neither does a condition on a transaction's `createEntity` entry, which Core ignores.

- 2697ec9: A read can now ask for the latest write. `GET /entity/:entityType/:entityId?latest=true` reads strongly consistently, at twice the read capacity. A plain read can lag a write by a moment.

  - React: `getEntity` and `useEntity` take `latest: true`. `getEntity` with `latest` reads from the server, skipping the cache, unless `forceFetch: false` is passed. On `useEntity` it sets how the read is made; add `forceFetch: true` to read again on mount. A `latest` fetch isn't shared with a plain fetch in flight. With `customUrl`, the flag is sent to that endpoint. Use it when the answer must include writes this client hasn't seen, such as after a lost response or a `409`.
  - Proxy: a get by ID with `?latest=true` has `latest: true`, so a rule can limit it.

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

- 323ce22: Deleting an entity frees its unique values at once. `DELETE /entity/...` and a transaction's `deleteEntity` now delete the entity's `UNIQUE#` rows in the same transaction, so creating another entity with the same unique value straight after the delete succeeds. Before, the rows were removed later by replication, so that create failed with `UNIQUE_VALUE_EXISTS`.

  - A row is deleted only while the entity owns it. A delete of a type with unique fields reads the entity strongly consistently first. A transaction's `deleteEntity` also reads the entity's `UNIQUE#` rows and deletes only those it owns, so an entity holding a value another entity owns, such as one it had before the field was made unique, can still be deleted in a transaction.
  - If another request writes one of those rows at the same moment, `DELETE /entity/...` answers `409 TRANSACTION_CONFLICT`, as creates and updates do. Retrying is safe.
  - Replication's clean-up after a delete now removes a replica only while it still belongs to the deleted item. Its index can lag, and the freed unique row may already belong to another entity.
  - A single transaction that deletes an entity and creates another with the same unique value now fails as two writes to one item (`400 TRANSACTION_VALIDATION_ERROR`). Before, it failed as `409 TRANSACTION_FAILED`. Split it into two calls. A transaction's `deleteEntity` uses one more item per unique value the entity holds.

- 8a9cc2f: Deleting a mutual now sends `mutual-deleted:<byEntityType>:<entityType>`, from `mutualService.deleteMutual` (which `DELETE /mutual/...` calls) and from a transaction's `deleteMutual`. Both used to send `mutual-updated:<byEntityType>:<entityType>` with only the keys, so a subscriber could tell a delete from an update only by its missing `parsedMutualPayload`. `MUTUAL_DELETED` was defined but never sent.

  **Subscribers that relied on `mutual-updated` for deletes need to subscribe to `mutual-deleted` as well.** The payload is unchanged: `{ byEntityType, byEntityId, entityType, entityId }`.

- 30779e9: The mutual processor takes a lock that has expired but that DynamoDB hasn't deleted yet. A worker that crashed or timed out while holding a lock no longer blocks every later relationship update for that entity until TTL removes it, which can take days. This is the same fix #408 made for the tag worker.

  - The lock lasts until 5 seconds after the worker's Lambda deadline, even when it's taken after waiting for another worker. Without a Lambda context it lasts 15 minutes, Lambda's longest timeout. It was a fixed 5 minutes.
  - A worker that stopped can take its lock back with its own retried event, which has the same version, once the lock expires. While the lock is still held, that retry waits instead of being skipped as stale.
  - A run that fails after taking the lock (an error while processing, or the final `entity-mutual-processed` event not sent) now marks the lock expired (the new `expireMutualLock`, only for its owner) instead of releasing it, so its retry takes the lock and runs. Before, the retry, carrying the same version, was skipped as a duplicate and the relationship change was lost. The lock is released only once a run has fully succeeded.
  - `createMutualLock` returns an owner token. `deleteMutualLock`, given it, releases only while that owner holds the lock. The processor no longer releases a lock it failed to take, which used to free another worker's lock. And if the write that takes the lock lands but its response is lost, the worker sees its own token and keeps the lock, rather than wait on itself until the lock expires.
  - Stale events (older than the last version taken) are still skipped. So is a duplicate of an event that already ran, until that run's lock expires. A later duplicate runs again: its writes change nothing, as each is conditioned on the relationship's last update time, but it publishes `entity-mutual-processed` again.

- 82806c4: Updating an entity's relationship field now gives the relationships it keeps to the `mutualDataProcessor` as stored, and no longer validates their `mutualData` when the field has no processor.

  - **With a `mutualDataProcessor`:** a kept relationship is passed to it as stored, with its `mutualId`, `data` and current `mutualData`. Before, it got an empty mutual, so a processor that sets a default for new relationships, such as a role, couldn't tell a kept relationship from a new one and wrote the default over the kept one's value. A processor that ignores `currentMutual` behaves as before.
  - **Without a `mutualDataProcessor`:** a kept relationship's `mutualData` isn't written; it only gets the update's `mutualUpdatedAt`, as before. Before, an empty `mutualData` was checked against the mutual's `mutualDataSchema`, so for a schema that requires a field, the update failed on every retry and ended in the dead-letter queue.

  New relationships still start from an empty `mutualData`.

- ca871f4: An event Core can't send is no longer lost silently.

  - **EventBridge entry failures:** EventBridge answers 200 when it doesn't accept an entry, and the SDK doesn't retry that. `publishEvent` now checks each entry and retries one EventBridge didn't accept, twice, with backoff. If the event still isn't sent, `publishEvent` logs `[monorise] EVENT_NOT_SENT` with the event's type and payload, counts it in the `EventsNotSent` CloudWatch metric (namespace `Monorise`, dimension `EventBus`), and throws `EVENT_NOT_SENT`.
  - **Requests answer as saved:** when a write is saved but an event that follows it can't be sent, Core's routes (create, update, upsert, adjust, delete, the relationship routes and transactions) still answer success, once every other event has been sent. The lost event is logged and counted. Before, a lost relationship event (`entity-mutual-to-update`, `entity-mutual-to-create`) vanished with no trace, and a lost entity event (`entity-updated`, `entity-created`, …) answered `500 INTERNAL_SERVER_EXCEPTION` for a write that was saved.
  - **Alarm:** with `alarms` on, `MonoriseCore` adds a CloudWatch alarm on `EventsNotSent` for its bus, sent to `alarmTopic`.
  - **Mutual creates:** a mutual create whose `asEntity` projection couldn't send one of its own events still sends `mutual-created`.
  - **Processors** that send events still fail the message when one isn't sent, so the queue retries it. The create-entity processor doesn't retry a `create-entity` event whose entity was saved, since a retry would create the entity again; its lost events are logged.
  - **Custom routes** that call `publishEvent` and let `EVENT_NOT_SENT` through answer `500 { code: 'EVENT_NOT_SENT', message, id }`, saying the write was saved.

- 545c538: A create or update that meets another write to the same item at the same moment is now run again, up to twice with a short jittered backoff, before Core answers `409 TRANSACTION_CONFLICT`. DynamoDB cancels such a write (`TransactionConflict`), so it wrote nothing, and running it again, reads included, is safe. This covers creates and updates that move unique values, and plain updates that meet a transaction in progress (`TransactionConflictException`). A plain update still meeting one after the retries now also answers `409 TRANSACTION_CONFLICT`, where it used to surface as an unhandled error. A failed condition or a taken unique value is still reported at once.
- 109a5ff: A transaction whose `createEntity` claims a unique value another entity holds now fails with `409 UNIQUE_VALUE_EXISTS`, naming the field (`username 'ann' already exists`), as a standalone create does. Before, it failed with `TRANSACTION_FAILED`. In-process callers of `executeTransaction` get a `StandardError` with that code, whose `context` holds the `field` and the `operationIndex`.

  A transaction cancelled only because another write met one of its items at the same moment (`TransactionConflict`) wrote nothing and sent no events. It now runs again, reads included, up to twice with jittered backoff. So two identical transactions racing for one unique value end with one committed and the other told `UNIQUE_VALUE_EXISTS`. A conflict that outlasts the retries answers `409 TRANSACTION_CONFLICT` instead of `TRANSACTION_FAILED`. Other failed conditions still answer `409 TRANSACTION_FAILED`.

## 5.0.0-dev.10

### Patch Changes

- 914baec: The tag worker takes a lock that has expired but that DynamoDB hasn't deleted yet. A lock left behind by a crashed or timed-out worker no longer fails every later event for that entity until TTL removes it.

  - The lock expires 5 seconds after the worker's Lambda deadline, so a timed-out worker's event finds it free on a later retry. Without a Lambda context it lasts 15 minutes, Lambda's longest timeout.
  - `createLock` returns an owner token, and `deleteLock` given that token releases the lock only while that owner holds it.

- 068a3c2: Transaction results for `updateEntity`, `adjustEntity` and `updateMutual` now read the committed item strongly consistently, so they no longer return the values from before the commit. `mutualService.getMutual` accepts `consistentRead`.

## 5.0.0-dev.9

### Patch Changes

- The dev pre-releases now include main's core 4.11.1 unique field fixes:

  - Upserting an existing entity checks a changed unique value for conflicts and moves its claim to the new value. A clash answers `409`, as on create and update.
  - Changing an entity's unique value no longer releases a claim that another entity owns.
  - An update or upsert that sends a unique field reads the entity strongly consistently.
  - A create that clashes on a unique value names the right field when another unique field is missing from the payload.

## 5.0.0-dev.8

### Patch Changes

- 7193fff: - A unique-field lookup preserves a newer cached entity when its replicated row is stale.
  - The tag worker acknowledges events for entities that no longer exist and releases its lock after processing failures.

## 5.0.0-dev.7

### Minor Changes

- 2a48692: Core's errors all answer JSON with a `code`:

  - An unknown path answers 404 `{ code: 'NOT_FOUND' }` instead of 500. Core's error handler ran as the last middleware, so a path with no route never reached Hono's not-found handler.
  - An unexpected error answers 500 `{ code: 'INTERNAL_SERVER_EXCEPTION', id }`, and is logged with that `id`. The error handler now runs as Hono's error handler; as a middleware it never saw thrown errors, which got a plain-text "Internal Server Error".
  - A missing or unknown API key answers 401 `{ code: 'UNAUTHORIZED', message: 'Missing or unknown API key' }`, matching the proxy's 401, instead of `{ status, message }` with a generic message. The analytics query API answers the same.

  Core no longer defines the `endpoint-error` event (`EVENT.GENERAL.ENDPOINT_ERROR`). Its handler never ran, so the event was never published.

## 5.0.0-dev.6

### Major Changes

- 50a993d: Conflicts answer 409 everywhere.

  - **Breaking:** a taken unique value (`UNIQUE_VALUE_EXISTS`) on create, update or upsert answers `409`, as it already did in transactions. It was `400` on create and update, and an unhandled `500` on upsert.
  - When DynamoDB cancels a write because another request wrote the same items at the same time, such as two creates claiming one unique value, Core answers `409 TRANSACTION_CONFLICT` instead of a `500`. Retrying is safe. This covers entity creates and updates, and relationship writes.

### Patch Changes

- a4e7abf: A transactional `createMutual` can link to an entity created by a `createEntity` in the same transaction. It used to read both entities from the table before the commit, so it couldn't find the new one.

## 5.0.0-dev.5

### Patch Changes

- The dev pre-releases now include everything released from main up to base 4.8.0 and core 4.11.0: indexed search, warnings instead of failures for removed analytics fields, mutual traces behind `MONORISE_DEBUG`, and the CloudWatch dashboard off by default. API key search checks now cover an entity's indexed `search` fields, not only `searchableFields`. Base, cli and sst stay a minor above main's releases, since dev adds API key policies, the proxy template and the `default` policy placeholder on top of them.

## 5.0.0-dev.1

### Major Changes

- fe8388b: Retire `account-id`: Monorise no longer does anything with user identity or auth.

  **Breaking, `@monorise/core`:**

  - Built-in routes no longer read the `account-id` header.
  - `entityService`, `mutualService` and `transactionService` methods no longer take `accountId`, and `afterCreateEntityHook` no longer receives it.
  - Events no longer carry `createdByAccountId`, `updatedByAccountId` or `deletedByAccountId`. To know who made a change, record the user in your own app; Core's events already carry the API key (`apiKey.policy` and `apiKey.fingerprint`).

  **Breaking, `@monorise/react`:**

  - The auth module is gone: `requestLogin`, `useProfile`, `getProfile`, `useIsUnauthorized`, `setIsUnauthorized`, `logout`, `authService`, the `authBaseUrl` option, and the store's `auth` state.
  - The axios instance no longer flags 401s as unauthorized; a 401 is in the error store like any other error.
  - Use your own auth library for sign-in, sessions and profiles.

### Minor Changes

- 2b0c3aa: Add the built-in `default` API key policy: keys you can narrow later without changing them. Keys under `default` in `API_KEYS` can do everything `full` can until the project defines a policy named `default`; from then on they get exactly what it grants. The SST placeholder for `API_KEYS` is now `{"default": ["secret1", "secret2"]}`, and `monorise init` scaffolds `monorise/api-keys.ts` and points `apiKeys` at it. The array form still gives every key `full`, unchanged.

## 4.11.0-dev.0

### Minor Changes

- 290ff27: Scoped API keys: every API key now resolves to a policy that decides which entity types, fields, relationships and custom routes it can read or write. See the new [API Keys](https://monorise.dev/api-keys) guide.

  **Nothing changes for existing projects.** `API_KEYS` still accepts an array of keys, and every key in it gets the built-in `full` policy, the same access as before. `full` passes every check below and pays nothing extra.

  ### Declaring policies

  Point the new `apiKeys` option in `monorise.config.ts` at a file that default-exports `defineApiKeyPolicies` from `@monorise/base`. Then map policy names to keys with the object form of `API_KEYS`:

  ```ts
  // monorise.config.ts
  export default {
    configDir: "./monorise/configs",
    apiKeys: "./monorise/api-keys",
  };

  // monorise/api-keys.ts
  export default defineApiKeyPolicies({
    "agent-read": "read",
    client: {
      entities: {
        [Entity.ORDER]: {
          read: "*",
          list: true,
          create: ["customerId", "items"],
          update: ["status"],
        },
        [Entity.LEARNER]: {
          read: "*",
          mutuals: {
            [Entity.COURSE]: { read: "*", create: ["role"], delete: true },
          },
        },
        [Entity.PRODUCT]: "read",
      },
      routes: ["checkout"],
    },
  });
  ```

  ```json
  {
    "full": ["proxy-key"],
    "client": ["client-key"],
    "agent-read": ["agent-key"]
  }
  ```

  - **Shorthands are broad, objects are exact.** `'read'` and `'write'` grant every field, tag and relationship at that level, listing included. An object grants only what it lists. Any write implies read on the same fields.
  - **Get and list are separate.** `read` allows getting a record by ID or unique field. Listing the whole type, searching and querying tags also need `list: true`. A get needs a reference the caller already holds; a listing pages through every record.
  - **Relationships are granted per direction**, keyed under the first entity in the URL. An entry for learner→course says nothing about course→learner.
  - **Pre-hashed keys.** An `API_KEYS` entry written as `sha256:<hex>` lets the secret hold a digest instead of the key.
  - **Fails closed.** A key under an undefined policy, or under more than one policy, is rejected with a 401 and logged.
  - **Typed names.** Entity field names, tag names and `mutualData` field names are typed from the configs the CLI generates.
  - **Validated at build and at start.** `monorise dev` and `monorise build` reject unknown entities, fields, tags and relationship targets, create grants that leave out a required field, and a policy file inside `configDir`. The API handler repeats the check at cold start. If it fails, the handler logs the problems and rejects every key under the project's policies, while `full` keys and the processors keep running.

  ### What a scoped key can do

  - **Entity types:** a type the policy doesn't list answers 404, the same as a type that doesn't exist. A listed type without the action answers 403 `FORBIDDEN`. Upsert needs both create and update.
  - **Field-level writes:** create, update and upsert bodies, adjustments and `mutualData` may only set fields in the matching list. Otherwise the request is rejected with 403 `FORBIDDEN_FIELDS` and the `fields` it named, and nothing is written.
    - Setting `entityId` or `createdAt` needs `$entityId` or `$createdAt` in the create list, as does an upsert.
    - A legacy `$where` may only name readable fields.
  - **Relationship fields** in entity payloads check their direction: create needs create; update needs create and delete. Creating an `asEntity` relationship also needs create on that entity type.
  - **Masked reads:** responses leave out the fields the key can't read. That covers entities, lists, tags, relationship `data` and `mutualData`, transaction results, and the entity a write returns.
  - **Field-matching requests:**
    - search needs `list` and read on every searchable field;
    - a unique lookup needs read on its field;
    - a tag needs `list`, plus `read: '*'` or an explicit `tags` grant.
  - **Transactions** are checked operation by operation before anything runs. One forbidden operation rejects the whole transaction, with its `operationIndex`.
  - **WebSocket:** `POST /ws/ticket` accepts only `full` keys, because ticket feeds aren't scoped yet.

  ### Custom routes

  Custom routes declare the permission they need with `requires()` from `@monorise/core`, per route or on a group. A policy grants permissions by name in `routes`:

  ```ts
  app.post("/checkout", requires("checkout"), handler);
  app.use("/reports/*", requires("reports"));
  ```

  - **No `requires()`, `full` only.** Existing custom routes keep working for existing keys and stay closed to scoped ones.
  - **Typed names.** The CLI types `requires()` with the names the policies grant.
  - **The resolved key.** Inside a route, `c.get('apiKey')` returns:
    - `policy` and `fingerprint` (the key's SHA-256 digest, safe to log);
    - `can(action, entityType, fields?)` and `has(permission)`;
    - `mask(entityType, entity)`.

  ### Tracing changes

  Every event published while handling an API request records the calling key in its detail, as `apiKey: { policy, fingerprint }`. That includes writes custom routes make through `container` services. Events from processors carry no key. Error logs include the policy name.

  ### Also

  - **Unique-lookup fix.** Unique-field lookups matched entity types by prefix, so `GET /entity/user/unique/email/…` could return a `user-profile` entity, and creating a `user` was rejected when a `user-profile` already used the value. Both now match the type exactly.
  - **Dead check removed.** A check meant to let `/core/public/*` through without a key never matched: every route already required a key, and still does.
  - **`monorise init` template.** The Next.js proxy now reads its key from `MONORISE_API_KEY`, set from the `X_API_KEY` secret in `sst.config.ts`, so each additional app can pass its own key without editing the proxy.

## 4.11.1

### Patch Changes

- 1107e7c: Fix three unique field bugs:

  - Upserting an existing entity now checks a changed unique value for
    conflicts and moves its claim to the new value. It used to skip the check
    and leave the old value claimed. A conflict on upsert now returns 400
    instead of 500.
  - Changing an entity's unique value no longer releases a claim that another
    entity owns. An entity that had the value before the field was made unique
    used to delete the other entity's claim when it changed its value.
  - An update or upsert that sends a unique field now reads the entity
    strongly consistently. A stale read right after another change could
    release the wrong value and leave the real one claimed for good, and an
    upsert right after a create could fail on the entity's own value.
  - A create that clashes on a unique value now names the right field when
    another unique field is missing from the payload.

## 4.11.0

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

- ad97d54: Core's `[MONORISE_DEBUG]` traces of mutual reads and writes, some of which printed mutual payloads, now log only when the `MONORISE_DEBUG` environment variable is set. Internal server errors are still always logged. The create-entity error log no longer prints request headers, which included the caller's `x-api-key`.

## 4.10.0

### Minor Changes

- 0a6dde6: Feature: `createMutual`, `updateMutual` and `deleteMutual` operations in `executeTransaction` (`POST /transaction`).

  A link change can now commit atomically with entity changes. The motivating case is a counter that must never drop below a floor while a link is removed — e.g. a player who must always keep at least one guardian:

  ```ts
  import { executeTransaction, transactional as tx } from "monorise/react";

  // player adjustmentConditions: { leave: { guardianCount: { $gte: 2 } } }
  await executeTransaction([
    tx.adjustEntity(Entity.PLAYER, playerId, {
      guardianCount: -1,
      $condition: "leave",
    }),
    tx.deleteMutual(Entity.GUARDIAN, Entity.PLAYER, guardianId, playerId),
  ]);
  ```

  Previously the two writes had to be issued separately, so a failure between them, or two guardians leaving at once, could leave the counter and the links out of step. Now, if the condition fails, the transaction returns `409 TRANSACTION_FAILED`, the link is kept and the counter is untouched.

  - **Same behaviour as the standalone calls.** Each operation reuses the standalone path's own preparation, so a transactional mutual validates and writes exactly what the standalone call would:
    - `MutualService.createMutual` is split into `prepareCreateMutual` (validate the payload against `mutualDataSchema`, read both entities, check no live link exists, build the records) and the commit. An `asEntity` projection is written in the same transaction, and its `afterCreateEntityHook` runs after the commit and before events are published.
    - `MutualRepository.updateMutual` is split into `prepareUpdateMutual` and the commit, with unchanged behaviour (`maxObjectUpdateLevel`, `returnUpdatedValue`, and `CONDITIONAL_CHECK_FAILED` → `MUTUAL_NOT_FOUND`). `MutualService.prepareUpdateMutual` validates the patch with the same `asEntity`-aware schema as `updateMutual`.
    - `MutualRepository.deleteMutual` builds its 10-minute soft delete through the new `prepareDeleteMutual`.
    - Each publishes the same event as its standalone call: `MUTUAL_CREATED`, `MUTUAL_UPDATED` with `updatedByAccountId`, and `MUTUAL_UPDATED` with `deletedByAccountId` for a delete.
  - **Builders.** `transactional.createMutual(byEntityType, entityType, byEntityId, entityId, payload?)`, `transactional.updateMutual(byEntityType, entityType, byEntityId, entityId, payload)` and `transactional.deleteMutual(byEntityType, entityType, byEntityId, entityId)`, in both `@monorise/core` and `@monorise/react`, take the same argument order as the standalone `createMutual`, `editMutual` and `deleteMutual`.
  - **Results.** Mutual entries carry the fields the standalone call returns: `byEntityType`, `byEntityId`, `mutualId`, `data`, `mutualData`, `createdAt`, `updatedAt` and `mutualUpdatedAt`. An `updateMutual` entry is read back after the commit, as `PATCH /mutual/...` is. When the same transaction also updated or adjusted a link's target entity, the entry's `data` is that entity's committed data, whatever the operation order.
  - **React cache.** `executeTransaction` updates the store exactly as the standalone `createMutual`, `editMutual` and `deleteMutual` do: both sides of the link, `useMutual` for the pair, lists never fetched (created, not marked fetched), chain-query lists left alone, new Map references so subscribers re-render, and each operation's standalone loading and error key. If an `updateMutual`'s post-commit read failed, the cache is left as it was. `@monorise/react` now has a vitest suite (run from the root `npm test`) that checks each of these against the standalone actions.
  - **Errors.** `MUTUAL_EXISTS` (createMutual on a linked pair) maps to `409`, and `MUTUAL_NOT_FOUND` (updateMutual or deleteMutual on an unlinked pair) to `404`, in line with the transaction endpoint's existing conflict and not-found codes. An unknown entity type is `400 INVALID_ENTITY_TYPE`, and a missing id or `updateMutual` payload `400 TRANSACTION_INVALID_OPERATION`.
  - **Limits.** Each mutual operation uses 3 of DynamoDB's 100 transaction items (plus the projection's items for an `asEntity` mutual). A transaction can't touch the same record twice, so one link can be changed only once per transaction (`TRANSACTION_VALIDATION_ERROR`). A `createMutual` reads both entities before the commit, so it can't link to an entity created in the same transaction.

  Two fixes in `@monorise/react` alongside:

  - **Transactions linking one entity to different targets no longer share an in-flight request.** The transaction call key is derived from its operations, and identically shaped batches still share one request. A `createMutual`'s loading key leaves out the target id, as the standalone `createMutual`'s does, so its share of the call key now includes it. Without that, a second transaction linking the same entity to another target was handed the first one's response and never sent.
  - **The standalone `deleteMutual` no longer reports a successful delete as failed when the by-side list was never fetched.** It updated `state.mutual[bySide]` without checking that the list existed.

  `TransactionService` takes `MutualService` as a new, optional, last constructor argument. `DependencyContainer` passes it, and a service built without it rejects mutual operations with `TRANSACTION_INVALID_OPERATION`, so existing direct constructions keep working.

## 4.9.0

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

## 4.8.0

### Minor Changes

- 2fcf320: Add optional `asEntity` to `createMutualConfig`, letting a mutual relationship declare — once, on the config itself — that it should also be materialized as a first-class `Entity`. Materialization is now always synchronous and strongly consistent, and `MutualService.createMutual`'s `options.ensureEntityStrongConsistentWrite` is **removed**.

  Previously, `asEntity` was only available as an ad-hoc option passed at each imperative `MutualService.createMutual(...)` call site. Most real usage doesn't call `createMutual` imperatively at all: entity configs wire relationships declaratively via `mutualFields`, and monorise's own lifecycle hooks call `createMutual` on the engineer's behalf under the hood — with no way to opt a declaratively-wired mutual into `asEntity` behavior short of hand-rolling an imperative call and losing the `mutualFields` DX.

  `createMutualConfig` now accepts an `asEntity` option — the `createEntityConfig(...)` result for the entity type this mutual should materialize as, not just an `Entity` enum value:

  ```ts
  const enrollmentEntityConfig = createEntityConfig({
    name: Entity.ENROLLMENT,
    displayName: "Enrollment",
    baseSchema: z.object({ role: z.enum(["student", "auditor"]) }).partial(),
    createSchema: z.object({ role: z.enum(["student", "auditor"]) }),
  });

  const enrollmentMutual = createMutualConfig({
    entities: [Entity.STUDENT, Entity.COURSE],
    asEntity: enrollmentEntityConfig,
  });
  ```

  When `asEntity` is set, `mutualDataSchema` must be **omitted** — it's derived automatically from `asEntity.finalSchema` (that entity's own `baseSchema` + `createSchema` + `effectiveMutualSchema`, merged — the same schema this codebase already validates every normal `createEntity` payload against), so the mutual's data shape can never drift from the materialized entity's own shape. `finalSchema` (rather than a narrower `baseSchema`/`createSchema`-only derivation) is used deliberately: the `asEntity` path fires `afterCreateEntityHook` on the synthetic entity — the same hook that wires up an entity's own further `mutualFields` — so anything narrower would silently break that wiring for any `asEntity`-targeted entity that itself declares further relationships. Providing both `asEntity` and `mutualDataSchema` on the same config is a hard error, enforced both when `createMutualConfig` is called (fails fast at config-definition time) and at `monorise build`/`generate` time (catches a hand-rolled `MutualConfig` object that bypasses the factory).

  Every place monorise resolves this mutual config into a `createMutual` call — the imperative `MutualService.createMutual`, and the async processor that fires for declarative `mutualFields` entries — now also creates a real `Entity` (`entityType: asEntity.name`, `entityId: <the mutual's own ulid>`, `data: <the mutual's own parsed mutualData>`), so the relationship can be looked up via monorise's indexed `tags` mechanism instead of scanning and filtering every edge in application code.

  An explicit `options.asEntity` passed directly at an imperative `createMutual(...)` call site still takes precedence over the config-level value. A mutual config that doesn't set `asEntity` behaves exactly as before.

  ### Removed: `ensureEntityStrongConsistentWrite`

  `MutualService.createMutual`'s `options.ensureEntityStrongConsistentWrite` is gone, and `createMutualConfig` never gained an equivalent. **Materializing the entity is now always synchronous**: it is written in the same DynamoDB transaction as the mutual, and `afterCreateEntityHook` fires immediately after the commit.

  If you pass `ensureEntityStrongConsistentWrite` at a `createMutual` call site, delete the line — `true` was already the behavior you now get unconditionally, and `false`/omitted is exactly the path being removed.

  What the old `false` default did instead was publish an async `CREATE_ENTITY` event, leaving a window in which the mutual existed and its projection did not. That window was the source of every serious problem in this feature: the async branch published a storage-narrowed payload where the synchronous branch passed the full one, so the synthetic entity's own `mutualFields` never wired on the async path, and a required `createMutualSchema` field made the consumer's `finalSchema.parse` throw and DLQ the record. It also needed a post-commit retry-gap fix and a self-healing existence probe on every update — machinery that only existed because there were two paths. All of that is deleted along with the branch.

  The honest tradeoff, stated rather than omitted: `TransactWriteItems` consumes **2x the write capacity** of a plain write and adds some latency. It does not, however, "widen the mutual write into a big transaction" — the declarative processor issues one transaction per mutual, so this is roughly 5 items against a 100-item limit. The stricter failure semantics are deliberate: if the entity write fails, the mutual write rolls back with it rather than leaving an orphaned edge.

  ### Two behaviours worth knowing before you adopt this

  **What gets stored is narrower than what gets validated.** Because `mutualDataSchema` is derived from `asEntity.finalSchema`, it includes the target entity's own mutual-field keys (e.g. an `ENROLLMENT` that itself declares `badgeIds`). Those keys are validated and forwarded to `afterCreateEntityHook` — that's what makes the synthetic entity's own `mutualFields` wiring work — but they are deliberately **not** persisted: `mutual.mutualData` and the synthetic entity's `data` are written through the narrower `asEntity.createSchema ?? asEntity.baseSchema`. Storing them would both break the "mutual fields are never stored" invariant that applies to every other entity in this codebase, and bake in ids that go stale the moment those relationships change. This narrowing applies only to configs that set `asEntity`; nothing about existing mutuals changes.

  **Deleting the mutual does not promptly remove the synthetic entity.** `deleteMutual` is a soft delete — it sets `expiresAt`, which replication treats as an update, not a removal. The synthetic entity is removed only once DynamoDB's TTL sweep physically deletes the mutual item, which AWS does not guarantee to be prompt (typically within 48 hours). Until then the entity stays fully readable, `tags` lookups included. This is the same characteristic the existing entity-level `ttl` feature has — no entity read path filters on `expiresAt` — but it matters more here, since indexed `tags` lookups are the main reason to reach for `asEntity`. If your reads must not see deleted relationships, filter against the mutual side (which _does_ gate on `expiresAt` and so reads as gone immediately) or carry an explicit status field on the entity. Documented in `www/docs/concepts/mutuals.md`.

- f750b6d: Fix: `updateEntity` now validates its payload as a partial, so a partial update is no longer rejected for fields it isn't touching.

  Both update paths — `EntityService.updateEntity` (`PATCH /entity/:entityType/:entityId`, i.e. the client's `editEntity`/`updateEntity`) and `TransactionService`'s `updateEntity` operation (`POST /transaction`) — validated the submitted payload against the entity's full `mutualSchema`, and `EntityService.updateEntity` additionally validated it against the un-partialed `baseSchema`. A patch that changed a couple of ordinary fields came back `400 API_VALIDATION_ERROR` with a `Required` error for every mutual field the update never mentioned:

  ```
  POST /transaction
  {"operations":[
    {"operation":"updateEntity","entityType":"parent","entityId":"…",
     "payload":{"state":{…},"status":"IN_PROGRESS","tallyA":0,"tallyB":0}}]}

  400 {"code":"API_VALIDATION_ERROR","message":"Validation failed",
   "details":{"fieldErrors":{"ownerIds":["Required"],"regionIds":["Required"],
     "catalogIds":["Required"],"members":["Required"]}}}
  ```

  This contradicted the declared types on both paths (`payload: Partial<EntitySchemaMap[T]>`), and it contradicted the transaction path's own handling of `baseSchema`, which was already `.partial()`ed. The only way through was for the caller to re-read every existing relationship and re-send it on every unrelated edit.

  Both update paths now derive their schemas through a shared `toPartialUpdateSchema` helper (cached per source schema). The change is deliberately narrow:

  - **Shallow, not deep.** A field the caller _did_ send must still satisfy its full declared shape — a wrong type, a bad enum value, or a half-built nested object is still a 400. Only _absence_ is forgiven.
  - **Create paths are untouched.** `createEntity`, `collectCreateEvents`, `afterCreateEntityHook`, `finalSchema` and `UpsertEntityController`'s insert case keep parsing against the strict `createSchema` / `createMutualSchema` / `effectiveMutualSchema`. `createMutualSchema` keeps working exactly as before — it just no longer has to be paired with a hand-written `.partial()` on `mutualSchema` to avoid breaking updates.
  - **`upsertEntity` is untouched — but NOT because `PUT` is replace-semantics.** On the existing-entity branch it builds the same field-level `SET #data.#<key>` expression `updateEntity` uses, guarded by `attribute_exists(PK)`, so a `PUT` against an existing entity already merges; a key the caller omits is a key the write never mentions. The real blocker is that `UpsertEntityController`'s mutual loop has no `if (!mutualPayload) continue` guard (unlike the update path), so a partialed `mutualSchema` there would publish `ENTITY_MUTUAL_TO_UPDATE` with `mutualIds: undefined` for every relationship the caller never mentioned. Fixing that is larger than this change. **Known consequence:** until it is fixed, the same payload gets 200 on `PATCH` and `POST /transaction` but still 400 on `PUT` for an entity that already exists.
  - **`adjustEntity` is untouched.** It never ran a schema parse; it validates finite numbers only.

  Mostly permissive, but **not entirely** — two behaviour changes to check before upgrading. Both apply even to configs already authored `.partial()` (the previously documented convention), so "I followed the convention" is not on its own a reason to skip this section.

  - **A patch with no recognised base OR mutual field is now `400`, where it used to be a `200` no-op.** `{}` and `{ typoedFieldName: 1 }` previously reached the repository, wrote nothing to `data`, still bumped `updatedAt` and still published `entity-updated`. They are now rejected. This is deliberate — a mistyped field name silently reporting success is worse than an error — but it is a rejection of input that used to be accepted. If you rely on `PATCH {}` as a "touch" to bump `updatedAt`, that call now fails.
  - **A top-level `.default()` on `baseSchema` is no longer injected into an update payload.** An update can no longer silently reset a field the caller never mentioned back to its create-time default (e.g. an unrelated edit resetting a stored `COMPLETE` status back to `PENDING`).

  Everything else is purely permissive: payloads that were accepted before are still accepted, and the fix only stops rejecting patches for fields they never touched.

### Patch Changes

- 88f5730: Fix: validation errors now return `400` instead of `500` in a bundled deployment.

  Three controllers detected a `ZodError` with `(err as ZodError).constructor?.name === 'ZodError'` — `execute-transaction`, `create-entity` and `update-entity`. A bundler renames the class (observed as `_ZodError` in a deployed Lambda bundle), so the check never matched and every service-level validation error fell through to the generic `500` handler.

  This only reproduces in a bundled build. Unbundled source keeps the original class name, so local runs and unit tests pass either way — which is why it went unnoticed.

  Now checks `(err as ZodError)?.name === 'ZodError'`. zod sets `name` as an own instance property in its constructor, so it survives identifier renaming — under `--minify` the class becomes something like `r`, while `name` stays `'ZodError'`.

  The three sites that detect with `instanceof ZodError` (`upsert-entity`, `create-mutual`, `update-mutual`) are deliberately unchanged: the imported binding and the thrown class are renamed together, so identity still holds under bundling. Only `constructor.name` was broken.

## 4.7.0

### Minor Changes

- 312916e: Add an `executeTransaction` action to `@monorise/react` that auto-updates the local cache from `coreService.executeTransaction`'s result, matching the cache guarantees `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` already give a single-entity call.

  Previously, `coreService.transaction` (the atomic multi-entity write backed by `TransactionService.executeTransaction`) had no action-layer wrapper — a transactional write left the local store untouched, forcing callers to hand-roll cache patching or force a refetch. The new `executeTransaction` action folds each result entry back into the store: entity `dataMap`, mutual lists, and tag slices.

  Along the way:

  - Renames the client-side service method from `transaction` to `executeTransaction`, matching `TransactionService.executeTransaction`'s own name and this codebase's verb-first action convention (`createEntity`, `editEntity`, ...).
  - Fixes `core.service.ts`'s call using a hardcoded `requestKey: 'transaction'`, which let concurrent calls collide on one shared loading/error slot. Every transaction operation already carries a real, deterministic key via the same convention `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` use (`getEntityRequestKey(mode, entityType, entityId)`), so there's never a need to invent one — a new shared `getTransactionOperationRequestKey` helper (`helpers/transactional.ts`) derives it per operation, for both the underlying HTTP call's own key and each operation's individual loading/error signal (so a component checking a specific entity via `useLoadStore`/`getError` sees "mutating" during a transaction exactly as it would during a standalone call on that entity).
  - Extracts `createEntity`'s mutual-store population into a shared `populateMutualsForCreatedEntity` helper, so an entity created via `executeTransaction` also appears in already-loaded mutual lists — previously only the standalone `createEntity` action did this.
  - Extends `TransactionResultEntry` (`@monorise/core`) with optional `createdAt`/`updatedAt`, populated in `TransactionService`'s `processOperation`, so the client can build a proper `CreatedEntity`-shaped cache row for `createEntity` results and bump timestamps for `updateEntity`/`adjustEntity` results.

## 4.6.0

### Minor Changes

- 74c8e35: Add optional `createMutualSchema` to an entity's `mutual` config, letting a mutual field be required only at creation time while `mutualSchema` itself stays `.partial()` for updates.

  Previously, `mutualSchema` was the single schema validated on both create and update. Making it non-partial to enforce a required mutual field at creation would also force every future _update_ to resend that same field, even for edits unrelated to the relationship. Keeping it partial to avoid that meant a create could silently omit a required mutual link — the entity would be created, but never wired to the relationship, with no error anywhere.

  `createMutualSchema` closes that gap: when defined, its shape is merged into `mutualSchema` on the create path only (`EntityService.createEntity` → `EntityServiceLifeCycle.afterCreateEntityHook`, `TransactionService.collectCreateEvents`, `UpsertEntityController`'s insert case, and `finalSchema`'s construction) — so `createMutualSchema` only needs to declare the field(s) it's tightening, and any other mutual field `mutualSchema` declares is still validated and wired on create. The update path (`EntityService.updateEntity`, `TransactionService.collectUpdateEvents`) is untouched and always uses the ordinary `mutualSchema`. Fully backward compatible — entities with no `createMutualSchema` behave exactly as before.

  ```ts
  const mutualSchema = z
    .object({ organisationIds: z.string().array() })
    .partial();
  const createMutualSchema = z.object({ organisationIds: z.string().array() }); // required on create only

  const config = createEntityConfig({
    name: "competition",
    displayName: "Competition",
    baseSchema,
    createSchema,
    mutual: {
      mutualSchema,
      createMutualSchema,
      mutualFields: {
        organisationIds: { entityType: Entity.ORGANISATION },
      },
    },
  });
  ```

## 4.5.0

### Minor Changes

- 837c455: Add opt-in Athena analytics with schema-generated entity and mutual datasets, durable history, daily current-state materialization, point-in-time backfill, named query API, deployment-managed views, and scheduled Iceberg models.

## 4.4.1

### Patch Changes

- ee44ed4: Return 404 instead of 500 when a named function update condition targets a missing entity.

## 4.4.0

### Minor Changes

- 7a95a4e: Add transactional writes for atomic multi-entity operations

  - `POST /core/transaction` endpoint for atomic multi-entity operations
  - Supports createEntity, updateEntity, adjustEntity, deleteEntity in single DynamoDB TransactWriteItems call
  - All-or-nothing: if any operation fails, entire transaction rolls back
  - Events (ENTITY_CREATED, ENTITY_UPDATED, ENTITY_DELETED) published only after commit succeeds
  - Condition support: adjustmentConditions and updateConditions work within transactions
  - React SDK: `transaction()` function for frontend usage
  - DynamoDB limit enforced: max 100 items per transaction

## 4.3.0

### Minor Changes

- 6488933: Add named conditions system for conditional entity writes

  - `adjustmentConditions`: server-defined preconditions for `adjustEntity`. `$condition` required when defined. Condition functions receive `(data, adjustments)`.
  - `updateConditions`: server-defined preconditions for `updateEntity`. `$condition` always optional. Condition functions receive `(data)`.
  - Clients send a condition name (`$condition: 'withdraw'`), server resolves to DynamoDB ConditionExpression. Raw operators never exposed to frontend.
  - Deprecates `adjustmentConstraints` (backward compatible — falls back automatically when no `adjustmentConditions` is defined).
  - **Breaking (security):** raw `$where` on `updateEntity` is now rejected by default (`INVALID_CONDITION`, 400) instead of silently accepted with a warning. Opt in per entity with `allowLegacyWhere: true` (not recommended) or migrate to named `updateConditions`.

## 4.2.0

### Minor Changes

- 04f6713: Add `createMutualConfig` for centralized mutualData schema validation. Define a Zod schema once for mutual relationships and reference it from both entity configs. Validates mutualData on create, update, and processor output.

## 4.1.0

### Minor Changes

- 9d175ef: Add `ttl` config to `createEntityConfig` for setting a DynamoDB TTL on an entity. Define `ttl.processor` to compute `expiresAt` (epoch seconds or a `Date`) from the entity's data; it's recomputed on every create/update/upsert. Returning `undefined` means no expiry for that record.

### Patch Changes

- 9d175ef: Fix bugs found while adding entity TTL support:

  - `Mutual#expiresAt` was stored/read as an ISO string, which DynamoDB TTL can't act on (it requires epoch seconds, type `N`). It's now epoch seconds, consistent with `Entity#expiresAt` and the raw lock-writing paths in `Mutual.ts`/`Tag.ts`.
  - `upsertEntity` threw a DynamoDB validation error when called with an `entityId` that had never been created, because the nested `data.<field>` update path requires `data` to already exist as a Map. It now delegates to `createEntity` when the update finds nothing to update, so a brand-new entity created via `upsertEntity` gets the same `LIST#`/`UNIQUE#`/`EMAIL#` replica rows, `uniqueFields` enforcement, and typed ID-collision error as any other newly created entity (previously it would silently create an incomplete, orphaned record).
  - `computeExpiresAt`'s merge-fetch swallowed any error (not just "entity not found") as if the entity didn't exist yet, so a transient DynamoDB error could silently produce a wrong `expiresAt` instead of surfacing. It now only treats the specific not-found case that way and rethrows anything else.
  - `ttl.processor` was always given the current operation's timestamp as `createdAt`, never the entity's true original creation date, so a TTL relative to creation (e.g. "expire 90 days after creation") would silently drift forward on every update. It's now the real `createdAt`.
  - `updateEntity` did up to 3 redundant `GetItem` reads for a single update when both `ttl` and a changed `uniqueFields` value were involved. It now shares one fetch and constructs the returned entity locally instead of re-fetching after a transactional write.
  - For an entity with both `uniqueFields` and `ttl` configured, updating a unique field on an update where `ttl.processor` returns `undefined` wrote the new `UNIQUE#` replica row with no `expiresAt` and returned an entity whose `expiresAt` disagreed with what was actually persisted (the main row correctly retains its previous `expiresAt` in that case). Both now correctly carry over the previous `expiresAt`.

## 4.0.0

### Major Changes

- e6a935f: Upgrade to SST v4

  - Bumped `sst` peer dependency from `^3.16.3` to `4.7.3`
  - Fixed internal type leak in `QFunction` that referenced `.sst/platform` paths
  - Updated `examples/basic` to use SST v4 and the unified `monorise` package
  - Added migration guide at `docs/MIGRATE-SST-V4.md`

## 3.2.0

### Minor Changes

- a76b169: Add conditional `$where` support to core entity PATCH updates so callers can apply atomic compare-and-set style updates with DynamoDB condition expressions.

  Map failed conditional checks to `CONDITIONAL_CHECK_FAILED` and return HTTP 409 from the update entity controller.

## 3.1.0

### Minor Changes

- b5a1fea: Add adjustEntity for atomic numeric updates on entity fields. Uses DynamoDB's native arithmetic expressions (SET field = field + delta) for race-condition-free concurrent writes. Useful for counters, accumulators, and real-time metrics.

## 3.0.4

### Patch Changes

- 9692fa3: Fix NaN limit in list-entities controller when limit query param is not provided

## 3.0.3

## 3.0.3

### Patch Changes

- da448be: Fix tag list endpoint crashing when limit query parameter is not provided. `Number(undefined)` produced `NaN` which caused a DynamoDB SerializationException.

## 3.0.2

### Patch Changes

- 5e8d320: Unified monorise package

## 3.0.1

### Patch Changes

- ddbee02: Add ScanIndexForward option to listEntitiesByEntity method for descending order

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

- e14f480: sync main branch fixes
  - #120
  - #121
  - #127
  - #138
  - #144
  - #148
- c3609ab: feat: dependency container access from custom route

## 1.0.0-dev.2

### Patch Changes

- e14f480: sync main branch fixes
  - #120
  - #121
  - #127
  - #138
  - #144
  - #148

## 1.0.0-dev.1

### Patch Changes

- c3609ab: feat: dependency container access from custom route

## 1.0.0-dev.0

### Major Changes

- 54beb03: monorise to support sst v3

## 0.1.13

### Patch Changes

- 2181e0a: fix unique field missing updatedAt timestamp

## 0.1.12

### Patch Changes

- dfdf262: fix tag processor race condition

## 0.1.11

### Patch Changes

- a6ce58a: unique field validation bug fix

## 0.1.10

### Patch Changes

- 5eafbba: feat: support limit mutuals returned

## 0.1.9

### Patch Changes

- 9ceb344: list mutuals and entities projection expression accepts any string.

## 0.1.8

### Patch Changes

- c134108: chore: expose MutualService class

## 0.1.7

### Patch Changes

- 087ae9d: code refactor:

  - refactor lastKey in core/data to receive and return as string, so users no need to wrap fromLastKeyQuery or toLastKeyResponse again
  - delete local mutual entities in deleteEntity function
  - add & expose helper function of getting requestKey, so users no need check back source code for create/edit/delete entity/mutual functions
  - added StandardErrorCode enum to organize all StandardError.code in framework

## 0.1.6

### Patch Changes

- 7fc2cf9: Update

  - chore: add `npm run dev` to ease development locally
  - feat: support more list tag query params
  - fix: potential undefined state
  - fix: unhandled message in processor/create-entity

## 0.1.5

### Patch Changes

- 84679d3: handle unique field transaction error

## 0.1.4

### Patch Changes

- edcc3e9: fix tsconfig exclude path to relative

## 0.1.3

### Patch Changes

- f23b09e: Change core package transpile target

## 0.1.2

### Patch Changes

- 992399f: fix @monorise/core export issue

## 0.1.1

### Patch Changes

- 68eac73: fix: @monorise/core export issue

## 0.1.0

### Minor Changes

- 47957b2: Introduce unique fields

### Patch Changes

- eccbfbd: - test cases for Mutual and Mutual Repository
  - fix get deleted Mutual still exists
  - refactored test helpers

## 0.0.4

### Patch Changes

- Updated dependencies [06e2048]
  - @monorise/base@0.0.3

## 0.0.3

### Patch Changes

- f95a5ed: \* chore(core): add tests for Entity and EntityRepository
  - fix(core): upsertEntity `updatedAt` not updated to latest time

## 0.0.2

### Patch Changes

- 6f5ce33: - expose `TagRepository` type
  - `listEntitiesByEntity`: added `'#'` at the end of `SK` value to prevent accidentally got unwanted entity (eg.: desire to get `company` entity but returned both `company` & `company-staff` entities)
  - `editEntity`: update local mutual state to latest entity data
  - `useEntities`: expose `lastKey` & `isFirstFetched` attribute
  - `useMutuals`: expose `lastKey` attribute and added `listMore` function

## 0.0.1

### Patch Changes

- 83579b5: update monorise/base as peer dependency
- 83579b5: Introduce core package
- 83579b5: update mock import
- 83579b5: Amend editMutual method to use PATCH method
- 83579b5: export data repository and service
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
  - @monorise/base@0.0.2

## 0.0.1-dev.4

### Patch Changes

- e48ed2e: Amend editMutual method to use PATCH method

## 0.0.1-dev.3

### Patch Changes

- b222348: export data repository and service
- Updated dependencies [b222348]
  - @monorise/base@0.0.2-dev.2

## 0.0.1-dev.2

### Patch Changes

- a2d3dab: update monorise/base as peer dependency

## 0.0.1-dev.1

### Patch Changes

- 9200378: update mock import

## 0.0.1-dev.0

### Patch Changes

- 4de00a9: Introduce core package
