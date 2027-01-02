# monorise

## 2.0.0-dev.27

### Patch Changes

- b7bbae4: The v2 codemod keeps a mutual field's `.length()` when a `.min()` or `.max()` comes with it: `.length(3).max(5)` becomes `{ min: 3, max: 3 }`, not `{ min: 3, max: 5 }`.

## 2.0.0-dev.26

### Minor Changes

- 03e17f1: `mutual()` takes a `max`: the most mutuals the field takes, checked on create, update, upsert and in transactions, as `min` is. It can't be set with `one`. A `min` above `max`, or a `min` or `max` that is negative or not a whole number, now throws when the config loads. Such a `min` was accepted before.

  The v2 codemod turns `.max()`, `.length()` and `.nonempty()` on a mutual field's list into `min` and `max`. It also marks the checks a mutual field can't have, such as a pattern for its IDs, and limits that differed between a create and an update, where it keeps the stricter one. It used to drop some of these without saying so.

### Patch Changes

- 083971d: - **Replication retries conflicting updates at once.** When a transaction was writing a copy that the replication processor had to update, the whole stream record failed and waited for Lambda to retry it. The update is now tried again, up to twice, before the record fails.
  - **Its error says what failed.** `REPLICATION_ERROR` is logged with the DynamoDB error behind it.
  - **The codemod's import alias.** In a file with its own `mutual`, the helper is imported as `mutualOf`, not `mutualField`, which is also the name of a tree's setting.

## 2.0.0-dev.25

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

## 2.0.0-dev.24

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

- ccc4569: `useMutual` no longer goes blank for a moment, then requests its relationship again, each time the relationship list refreshes. `useMutual` and `useMutuals` shared one list in the store, and a refresh replaced it with page one, so a relationship on a later page (item 30 of a list read 20 at a time, say) dropped out of it.

  A relationship read on its own, by `useMutual` or `getMutual`, in the browser or on the server, is now kept beside the list under its own key, so reading it no longer adds it to the list `useMutuals` shows. `listMore()` pages still drop out on refresh. While a `useMutual` is mounted, a refresh of page one keeps its relationship, even one that moved to a later page. It goes once the server shows it's gone: the refresh read the whole list (no `lastKey`) and it isn't there, or the relationship or its entity was deleted, by this client or a live update. One kept on its own also goes when a read of it answers `404`. Once no `useMutual` shows it, the next refresh of page one drops it. A relationship kept this way has its own read time for `refetchAfterMs`: reading the list doesn't count.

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

## 2.0.0-dev.23

### Minor Changes

- 2e9c8e5: - **`entity-deleted` events carry the entity's last `data`**, so a consumer can tell, say, which parent a deleted record belonged to. It's the whole entity, as in `entity-created`. WebSocket messages don't carry it. A `deleteEntity` in a transaction now always reads the entity first. There, and for types with unique fields, a change made between that read and the delete can be missing from the data.
  - **Alarms say when they clear.** Every alarm of Core and `QFunction` now notifies the alarm topic on returning to OK too. For the alarms that count failures, OK means no new ones, not that the failed work was redone. A dead-letter queue's alarm keeps its state while SQS reports nothing. **On the first deploy after upgrading**, each alarm that had no data, typical of an unused dead-letter queue's, can send one OK, then or when its first data arrives.
  - **A relationship made through the API or a transaction whose entity was deleted while it was being linked** is removed at once, and no longer announced as created: no `MUTUAL_CREATED` event, and no events for its `asEntity` entity.
  - **`mutualRepository.listEntitiesByEntity` takes `ExpressionAttributeNames`**, so its `ProjectionExpression` can name fields under `data`.
- 0ecc080: - **`useEntities` drops entities deleted elsewhere when it reads its list again**, with `refetch()`, `forceFetch` or `refetchAfterMs`. They used to stay until a reload. Only the IDs the page covers are checked, and entities never read from the server stay. A mounted `useEntity` whose entity is dropped returns `undefined`, not necessarily with an `error`. Such a read made while another list read of the type is loading now waits for it, instead of being handed its answer. It also reads again after an earlier list read failed, where it used to do nothing.
  - **A deleted entity no longer comes back from a read that lags the delete.** For 30 seconds after this client deletes it, a live event says it's gone or a list read finds it gone, lists, searches and unique lookups that still return it are ignored for that entity, unless it was created again.
  - **`useMutuals`, `useMutual` and `getMutual` take `latest: true`**, as `getEntity` does, to read the latest write. Such a read is no longer handed the answer of a plain one in flight. `params: { latest: true }` on a list gets that too.
- 38209d1: The query hooks take `refetchAfterMs`: when a component mounts, or what the hook reads changes, the hook reads again if the cached data was read from the server at least that long ago, showing the cached data meanwhile. Without it, a hook still reads once and keeps the data until `refetch()`.

  ```ts
  useEntities(Entity.USER, { limit: 20 }, { refetchAfterMs: 60_000 });
  ```

  It works on `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities`. It isn't a timer: nothing is read while the component stays mounted. Components reading the same data share its age. A list and its rows that mount together make one request, for the list. After a read that fails, the hook waits as long before trying again.

  `useMutual` also takes `forceFetch` and returns `refetch`, as the other hooks do, and `getMutual` takes `forceFetch`. **They used to ignore `forceFetch`, so if your app already passes it to them, they now read again**: `useMutual` on each mount, and `getMutual` on each call. Remove it where you don't want that.

### Patch Changes

- 8e99f5f: `slackWebhook` on `MonoriseCore` is deprecated. It never did anything: nothing read it, so no alarm reached Slack through it, though the docs said it connected the alarm topic to Slack. Setting it now prints a warning at deploy. It stays in the type so apps that set it still compile, and will be removed in the next major version.

  To receive Core's alarms, subscribe to `alarmTopic`: the SST docs' new "Getting alarms" section shows a function posting to a Slack webhook, and an email subscription.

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

## 2.0.0-dev.22

### Minor Changes

- e2b0677: Pages can now render on the server with their data, in any React framework. `createServerReader`, from the new `monorise/react/server` entry, reads entities, lists and relationships in a loader or server component by calling your own proxy, so the same sign-in and rules apply as in the browser. Pass its `serverData()` to `ServerDataProvider`, and `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities` render with it in the server's HTML and don't fetch it again in the browser. One visitor's data never enters the store the server shares between requests.

  `timeoutMs` limits how long each server read may hold up the page. For this, a proxy now exposes its `basePath`, and stops a read from Core when the request for it is given up. Code that builds its own object of the type `ProxyHandler`, rather than taking it from `createProxyHandler`, needs to add `basePath`.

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

### Patch Changes

- 4b0d66c: `useEntityByUniqueField` no longer sends its lookup again and again when the answer is an entity that has since changed the value, as when its unique row lags an edit. It asks once and shows nothing. `refetch`, another value or a new mount asks again. If the entity it found gives the value up and later takes it back, the hook shows it again.

## 2.0.0-dev.21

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

- 9c02577: The doc comment of `createMutualSchema` uses a clearer example.
- 7a2bdfe: The packages no longer ship files that aren't theirs. `@monorise/sst` and `monorise` included about 384 generated files of SST's own source types, and the types of Monorise's tests and build config.

  `QFunction.subscribe` now declares its return type from your app's SST, as `ReturnType<sst.aws.Bus['subscribe']>` or that of `subscribeQueue`. It used to refer to the files that are gone.

  `@monorise/cli`'s `main` and `types` point to files that exist.

- a80c712: A transaction's errors say which operation they refuse.

  - **`operationIndex`.** When Core refuses one operation of `POST /transaction`, such as for an invalid condition, ID, payload or adjustment, or a unique value that's taken, the answer names it, counted from 0. In-process callers find it on the error. If several are refused, it names one of them.
  - **An operation that isn't an object,** such as `null`, answers `400 TRANSACTION_INVALID_OPERATION`. It answered 500.
  - **Analytics models.** A model whose `schedule` isn't `rate(...)`, `cron(...)` or `at(...)`, which is all AWS takes, now fails before anything is deployed, with an error that names the model.
  - **Devtool.** It reads fields through Zod 4 wrappers such as `lazy`.
  - **Proxy.** The examples in its doc comments use neutral names.

- fb1d253: An upsert (`PUT /entity/:entityType/:entityId`) that sends `$condition` or `$where` now answers `400 API_VALIDATION_ERROR`. An upsert takes no condition, and before, it ignored the key and wrote anyway. To write conditionally, update the entity with `PATCH`.
- 0da1e44: Core's logs no longer show the full message of a validation error from `zod/v4-mini` or `zod/v4/core`, which can quote the values it refused. They name the field and the kind of problem, as they already do for other Zod errors.

## 2.0.0-dev.20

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

- 5a16ed7: The proxy refuses writes another site could make with a visitor's cookies, and paths a deployed Core would read differently from its rules.

  - **Cross-site writes.** `createProxyHandler` answers `403 CROSS_SITE_REQUEST` to a `POST` to Core's own routes from another origin, unless it's sent as `application/json`. A browser sends JSON, and any `PUT`, `PATCH` or `DELETE`, only after a CORS preflight, so those are still taken. An app on another origin that sends a `POST` with no body, such as linking two entities with no data, must send `{}` as JSON instead. Servers, the same origin and custom routes (`/app/*`) are unaffected.
  - **Ticket requests.** `generateWebSocketTicket` encodes `entityType` and `entityId`, so an ID can't change which Core route is called. It and `closeWebSocketConnections` throw on an ID that would, or on an empty one.
  - **Paths.** API Gateway decodes a path before Core reads it, so some encoded IDs reached Core as another ID or route than the rules had checked. `createProxyHandler` now answers 400 to a path segment, a custom route's included, that contains `/`, `\`, `?`, `#`, a control character or `%` with two hex digits, ends in a space, or is `.` or `..`. It refuses the same in an operation's `entityId` or `byEntityId` when the ID comes from the body, since a rule may look it up by path.

- 042632d: A create refuses an `entityId` that no route could read. An ID with a `/`, for example, could be created, but once deployed every request for it answered 404, and one with a `?` or `#` read another entity.

  `POST /entity/:entityType`, an upsert that creates and a transaction's `createEntity` now answer `400 INVALID_ENTITY_ID` to an ID that contains `/`, `\`, `?`, `#`, `%` or a control character, ends in a space, or is `.` or `..`. In-process callers get a `StandardError` with that code.

  **Upgrading:** if your app builds IDs from other values, such as URLs or file paths, encode them without these characters, for example with base64url. Entities that already have such an ID aren't changed, and in-process code can still read, update and delete them.

- b53c831: The replication processor's dead-letter queue has a CloudWatch alarm, like Core's other dead-letter queues. It goes off when a change couldn't be copied after every retry, and is sent to `alarmTopic`. AWS bills it as one more alarm per stage; `alarms: false` leaves it out with the rest.
- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 2.0.0-dev.19

### Minor Changes

- f257d38: A lookup by unique field can now read the latest write from React. Core accepts `?latest=true` on unique-field lookups (#445), but React couldn't send it: the service built the URL with no parameters, `useEntityByUniqueField` took no `latest`, and the store-level lookup wasn't exported. A plain lookup reads the unique value's copy, which Core updates a moment after each write, so a lookup right after a change kept returning the old copy.

  - `refetch({ latest: true })` on `useEntityByUniqueField` reads the entity's latest write, strongly consistently. `refetch()` with no argument, and `onClick={refetch}`, work as before. The hook's own `latest: true` sets how it reads; as on `useEntity`, add `forceFetch: true` to force a read on mount.
  - `getEntityByUniqueField(type, field, value, opts)` is exported. With `latest: true` it reads even when a copy is cached, and keeps the answer in the cache, as `getEntity` does.
  - A latest lookup, or one to a `customUrl`, isn't shared with a lookup in flight to another endpoint or without `latest`.

### Patch Changes

- ac756ea: An entity's `updatedAt` now follows commit order, so copies, relationship links and clients no longer keep a stale version.

  **The bug.** A write took its `updatedAt` from its Lambda's clock when it started. A write that started earlier could commit later: after a slower path (a strongly consistent read, a transaction moving unique values), or on a Lambda whose clock ran behind. The main item took its older stamp, and its `updatedAt` went backwards. Everything that keeps only the newer stamp then kept the version before it, until the entity changed again:

  - the replicator's copies (list, tag, unique-value, email and relationship copies), refreshed only with a later stamp;
  - relationship links, since the relationship processor uses the stamp as its event version;
  - clients' newer-copy checks.

  For example, a record published right after another write stayed listed as a draft.

  **The fix.** Every write to an entity's main item (update, adjust, upsert, and a transaction's update and adjust) now adds `attribute_not_exists(updatedAt) OR updatedAt < :stamp` to its condition, and asks for the stored item when a condition fails. A write that lost only on its stamp waits a moment at random, stamps 1ms past the stored one, and writes again. Stored stamps rise in commit order, so every existing comparison agrees with it, with no change to stored data. A unique value's row is stamped as the main item is, so later writes refresh it.

  No write fails where it didn't before. Under heavy contention on one entity, such as many concurrent adjustments to a counter, a write that still loses after five new stamps (a transaction: after two runs) is written without the stamp's condition, as before, and logs a warning. A stored `updatedAt` that isn't an ISO time never blocks a write. Creates, which have no stored stamp, are unchanged.

- 00b9e3a: The devtool now answers only its own page and local programs. A request from another website, from another local app's page, or under a hostname other than `127.0.0.1` or `localhost` gets 403, so a site open in the same browser can't use the stage the devtool is connected to. A malformed URL gets 400 instead of stopping the devtool.
- 4b53417: An ephemeral send over a feed's connection is no longer dropped before the feed has a socket. Typing right after opening a conversation sent before the feed's first ticket had arrived, and that signal went nowhere. The same happened to a send made after a drop: it went to the socket that had just closed. The feed now sends only over a connected socket. Otherwise, including while a socket is still opening, it holds the message, up to the latest 100, and sends it once a socket is connected, so a socket that never opens loses nothing. Held messages can therefore arrive late, after a reconnect. Held sends are dropped when the feed unmounts.

  Also, the feed ignored nothing the socket manager reported before connecting: the manager reports `disconnected` as soon as a handler is added, which the feed took for a drop. Its first connect was counted as a failure and scheduled a retry, and a ticket renewal's socket was dropped as stale, so it never took over, and the old socket was left open. The feed now ignores states reported before it connects.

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

- 14d6af8: Proxy rules now see every write a request makes, as Core will make it. A rules table may need a rule for an operation it wasn't asked about before; outside production, the proxy logs the rule to add.

  - **Relationship fields with `toMutualIds`,** and values that aren't a list of IDs, are a relationship `create` without an `entityId`, since only Core knows the IDs. Before, no relationship `create` was described.
  - **Relationship fields of an `asEntity` entity,** sent in the relationship's `mutualData`, are relationship `create`s too. A relationship field also uses its own `asEntity`, not that of another field to the same type.
  - **IDs that aren't strings.** A transaction entry, or a `POST /entity/:type` body, with an `entityId` such as `["o1"]` is refused with 400. Before, its operation had no `entityId`. An update, adjust, delete or relationship entry without one is refused too.
  - **Query parameters** are forwarded as the rules read them, so a percent-encoded name can't make Core read another value. A custom route's query string is still forwarded as sent.
  - **`$where`** on an update is the operation's `where`, so a rule can refuse it.

- 287a16d: React now remembers the server copies it gets from entity lists (`useEntities` and `listMore`), search results, live updates (`useEntityFeed` and `useEntitySocket`) and create responses, as it already did for writes, `getEntity`, tag lists and unique lookups. Before, a newer copy from one of those could be replaced by an older one read after it. For example, a live update showed version 3, then a forced `getEntity` read a lagging version 2 and replaced it.

  Each of those reads now also stores only the newest copy, judged by the copy's own version against the cached one, including `useEntitySocket`'s own list reads (its first page, `fetchMore` and the refresh on reconnect) and a create response that arrives after a live update. A list keeps a cached copy only when it's newer than the one it read, where it used to always keep the cached copy. A local change keeps the version of the copy it was made on: a newer server copy replaces it, and an older one, such as a lagging search result, doesn't, as for the other reads. Lists and searches through a `customUrl` behave as before: a list keeps a cached copy over the endpoint's row, whose shape may be partial.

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

## 2.0.0-dev.18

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

## 2.0.0-dev.17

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

- 6603b97: `useEphemeralSocket` now works over a feed's connection. It used only the shared socket from `initializeWebSocketManager`, while `useEntityFeed` keeps a connection of its own. So an app with a feed had to open a second socket for typing indicators and other ephemeral channels, and that socket's ticket followed a feed too, receiving every feed change twice.

  With no shared socket, `useEphemeralSocket` now uses the most recently mounted `useEntityFeed`'s connection. Neither hook is called differently.

  - The feed's ticket must grant the channel in `grants.channels`, e.g. `channels: ['typing:*']`.
  - `isSubscribed` is `false` until a feed is mounted, whichever mounts first.
  - The hook's channels carry over to each new socket the feed opens on renewal or reconnect.
  - A message both of a feed's sockets deliver is passed on once.
  - With a shared socket, nothing changes.

  The hook also now calls the `onMessage` from its latest render, not the one from when it subscribed.

- f41ba26: A hook's `error` now carries the server's own `code` and `message`, as the `RequestError` that `mutate()` resolves with does. The error store kept `{ code: statusText, status, message: body }`, so `error.code` was the HTTP status text (`'Conflict'`), and `error.message` was the whole response body, an object, though it's typed as a string. Now:

  - `code` is the body's `code` (e.g. `'UNIQUE_VALUE_EXISTS'`), or the status text when the body has none;
  - `message` is the body's `message`, the body itself when it's text, or the status text;
  - the new `data` holds the whole body.

  **Behaviour change:** code comparing a hook's `error.code` with status texts such as `'Conflict'` must compare with the server's codes instead (or check `error.status`), and code reading fields of `error.message` should read `error.data`.

- bcb2074: `@monorise/sst` needs SST 4.17.1 or later, and warns at deploy when WebSocket is on without `entityTypes`.

  - **SST 4.17.1 or later (peer dependency `^4.17.1`, was `^4.7.3`).** Turning WebSocket on makes SST set API Gateway's account-wide CloudWatch role when the region has none. Before SST 4.17.1, the stage that set it unset it again on its next deploy or removal, breaking logging for every REST and WebSocket API in that region of the account. From 4.17.1 the setting is kept. Upgrade SST before upgrading. If a stage set the role on an earlier SST, check the setting after its first deploy on 4.17.1 or later.
  - **A deploy warning without `webSocket.entityTypes`.** Without it, every write in the table invokes the broadcast function and every entity type is broadcast. `sst deploy` now prints a warning naming the component. Nothing else changes, and an empty list is still refused.

- 18f1bc5: A lookup by unique field can read the latest write. `GET /entity/:type/unique/:field/:value` reads the unique value's row, whose copy of the entity replication updates after each write, so a lookup right after an update returned the old data. With `?latest=true` it reads the row strongly consistently, then the entity the row points to, also strongly consistently: about four times the read capacity of a plain lookup. `EntityRepository.getEntityByUniqueField` takes `consistentRead` for the same. If the entity no longer holds the value (it moved between the two reads), the lookup answers 404. The proxy marks such a get with `latest: true`.

### Patch Changes

- 87c7da0: When `adjustEntity` is refused with a `409` (its condition failed), it now reads the entity again with `latest: true`. A 409 usually means another write just changed the entity, and the eventually consistent read it made before could still return the copy from before that write, so the screen kept showing a stale value. The strongly consistent read costs twice a plain one, and happens only on a conflict.
- 8dfd160: The mutual processor now runs an `asEntity` projection's create hook again when it retries a run that failed after creating the link. It saves the link and its projection in one transaction, then runs `afterCreateEntityHook` to send the projection's `ENTITY_CREATED` and relationship events. If that hook failed, the retry found the link already there and left it, so those events were never sent. Now, when a retry finds a kept `asEntity` link created at its own event's `publishedAt`, it reads the projection and runs the hook again. Only a retry can find that, since a successful run's lock makes later copies of the event skip. A run can also fail after the hook succeeds, so the projection's events can be sent twice, as events can be.
- 8442b7d: WebSocket events now carry a record as the HTTP API returns it. A broadcast sent the whole unmarshalled stream image as `payload.data`. That included the item's keys and index attributes (`PK`, `SK`, `R1PK`, `R2PK`…) and, for a relationship, `byData`, its copy of the other side's data. It now sends the entity's or relationship's public fields, the same `toJSON()` the HTTP API returns. The fields clients use (`entityType`, `entityId`, `data`, `mutualData`, the timestamps) are unchanged.
- 95f53fc: `monorise dev` now picks up config edits without a restart. It loaded configs with `import()`, and Node caches an ES module for the life of the process, so after an edit the watcher regenerated from each config as it was at startup. Generated files and the relationship checks didn't change until `monorise dev` was restarted. Each generation now loads `monorise.config.ts`, the entity configs, and everything they import in a fresh tsx namespace, which it unregisters afterwards.

  The watcher also watches the project files the configs import from outside the config directory, such as shared mutual configs and `monorise.config.ts`, so editing one regenerates too.

- 491c521: Entities no longer vanish from the React store.

  - **Snapshots:** `useEntities`' listing and `getMutual` rebuilt the entity map from a copy taken before their request, so an entity fetched or written while the request was in flight disappeared when it answered. Both now write into the store as it is when the answer arrives.
  - **Ranges:** a listing with `skRange` replaced the whole entity map with the rows in its range, so every other entity disappeared, including the ones `useEntity` and `useEntityByUniqueField` were showing. It now merges into the cache, and `useEntities` with `skRange` lists the cached entities whose IDs are in the range. A range read in full (no `lastKey`) still drops cached entities in the range that it didn't return.
  - **Duplicates:** `useEntities` listed every value in the map, so an entity looked up by unique field, which is also stored under its `field/value`, appeared twice. It now lists entities by ID only.

- bc6c259: The WebSocket feed fan-out no longer counts deleted relationships. Deleting a relationship gives its record an `expiresAt`, and DynamoDB's TTL removes the row up to about 48 hours later. The relationship lists and `getMutual` already leave such a record out, but `queryMutualConnectionsOfType` didn't. So everyone who had left a channel stayed a broadcast candidate, and kept receiving its changes if connected, until the row was removed. It also slowed every broadcast on a busy relationship. That query, and `queryMutualConnections`, now apply the same filter as the lists.
- d85fb0a: A live feed's refill, and `refetchMutuals`, read a relationship list again with the options its first page was read with (`limit`, `params`, `customUrl`). They read with no limit, and Core then returns every item, so on every connect a list opened with `{ limit: 50 }` came back whole, its entire history.
- d6982cc: `useEntityFeed` no longer re-reads every list it follows on each ticket renewal. It renews its ticket about every 28 minutes by opening a new socket, and since the feed catch-up change every connect refilled each loaded list the feed follows, so every open client re-read all of them every renewal, though nothing was missed. A renewal now opens the new socket before closing the old one. The old one keeps delivering until the new one opens, so no broadcast falls between them, and neither the refill nor `onConnected` runs.

  - If the old socket drops before the new one opens, the hook refills as after any reconnect, and calls `onConnected` with `isReconnect: true`.
  - If the new socket doesn't open, the old one keeps delivering, `isConnected` stays `true`, and the hook tries again a minute later.
  - The first connect and real reconnects refill as before.

- ef71a07: A deleted relationship no longer comes back in live clients.

  - **Core:** deleting a relationship gives its record an `expiresAt` (DynamoDB removes it later), which the stream reports as a change, so the WebSocket broadcast sent it as `mutual.updated` with the record's data. It now sends a change that leaves a relationship record expiring as `mutual.deleted` with no data, as Core's reads already treat such a record as gone. A link revived from a delete is sent as `mutual.created`. The record's later removal still sends `mutual.deleted`, which changes nothing.
  - **React:** `useEntityFeed` and `useMutualSocket` stored any `mutual.created` or `mutual.updated` that had data, so about a second after `deleteMutual` the link was back in the store until the next refetch. They now take a link whose data carries `expiresAt` as deleted, which also covers servers from before this change.
  - **Behaviour change:** code listening to raw WebSocket messages sees a deleted relationship as `mutual.deleted` rather than `mutual.updated`.

- 1d5a5b4: A transaction's `adjustEntity` now applies the deprecated `adjustmentConstraints`, as the standalone adjust does. It ignored them: an adjust of `{ stock: -5 }` on stock 0 with constraint `min: 0` was refused standalone (409), but succeeded inside a transaction and left stock at -5. Both paths now share one resolver, so they refuse the same adjustments. The resolver also no longer sends an attribute name that no condition uses. Adjusting a field that has only a `min` upward, alongside a checked field, made DynamoDB refuse the request, and the standalone adjust answered 500.
- 3a60299: `useEntityByUniqueField` now shows edits made after its lookup. A lookup stores the entity under its ID and under a `field/value` slot, and the hook read the slot, which edits, adjustments, transactions, deletes and live events don't update. So a page that read by unique field kept showing the pre-edit copy, and an entity after it was deleted, until it fetched again. The hook, and the cache check before a lookup, now read through to the entity's ID slot. When the entity was deleted, or no longer holds the value, they find nothing, and the lookup asks Core again.
- 057dbc6: `useEntities`' `refetch()` now reads again with the hook's `limit`. It passed only `skRange` and `all`, so a hook created with `{ limit: 20 }` refetched without a page size, and Core returned its default page instead of the 20 the hook asked for.

## 2.0.0-dev.16

### Minor Changes

- bedcc91: `useEntityFeed` catches up on what it missed, and says when it stops reconnecting.

  - **Refills on every connect, the first included.** The server doesn't replay broadcasts. A change made while the ticket was fetched, just after a page loaded its lists, used to stay missing until a reload, because the feed refilled only after a reconnect. It now refills on the first connect too.
  - **Refills every list it updates.** It used to refill only lists keyed by its own entity. It now refills every loaded relationship list keyed by its entity or listing a type its ticket follows, such as a channel's messages for a feed that follows messages. Each refill is the same read as `useMutuals`' `refetch`, so links changed here a moment ago are kept.
  - **`onConnected({ isReconnect })`** runs on each connect, to refetch anything else the feed updates. New `refetchMutuals(byEntityType, entityType, byEntityId)` reads a relationship list again outside a component.
  - **Reconnects, then says when it stops.** A connection that never opened, or dropped soon after opening, got no retries. A ticket route that failed for about 7 seconds ended in `TICKET_FAILED` with no further tries. And a feed that stopped retrying set no error, so `isConnected` stayed false with no explanation. Now any failed attempt (the ticket route, a drop, a socket that never opened) is retried after 2, 4, 8, 16 and 32 seconds, and the count starts again once a connection stays up for 5 seconds. After five failures in a row it sets `error.code` to `'RECONNECT_GAVE_UP'`, with the last failure in the message. The new `reconnect()` tries again from a fresh count. `'TICKET_UNAUTHORIZED'` still stops at once.
  - **Behaviour change:** the feed no longer sets `'TICKET_FAILED'`. It retries, then sets `'RECONNECT_GAVE_UP'`. A failed ticket renewal while the socket is still open no longer sets `isConnected` to false: the socket keeps delivering, and the hook renews again a minute later.
  - **One connection per ticket refresh.** Replacing a connection with a fresh ticket no longer schedules a second reconnect.
  - **Core and proxy:** the ticket response includes `feedTypes`, the types the feed follows as given or resolved.
  - **Docs:** websocket.md describes which changes reach a feed: a record's own changes reach feeds of that record or of records linked to it, and everything else arrives through the copy on a link. It also says broadcasts aren't ordered across records, even ones from one transaction.

### Patch Changes

- 0d86c87: The `mutualDataProcessor` JSDoc says exactly what happens to its result. With a `mutualDataSchema` (every `createMutualConfig` has one), the result is parsed first: undeclared keys are dropped, defaults filled in, and a value the schema refuses fails the update on every retry, until the event reaches the dead-letter queue. A new relationship gets the parsed result as its whole `mutualData`. A relationship an update keeps has it merged one level deep: each top-level key replaces that key's value whole, and a key left out is kept if the schema lets it be left out with no default. A key can't be removed: `null` is stored where allowed, and `undefined` fails the update unless the schema drops or defaults it. No behaviour changes.
- 4559cf5: Local copies no longer count as versions. `updateLocalEntity` and `upsertLocalMutual` stamped `updatedAt` as now, so the keep-newer checks in tag lists and unique lookups ignored a real server copy whose `updatedAt` was a moment earlier, and optimistic data stayed over the server's until a later change.

  - A local entity keeps the `createdAt` and `updatedAt` of the copy it replaces, so the next server read replaces it. With no copy before it, `updatedAt` is empty.
  - A read older than the server copy the local change was made on still leaves the local change in place.
  - An upserted local relationship keeps its link's ID, `createdAt`, `updatedAt` and `mutualUpdatedAt`, so anything ordered by them doesn't move. A new local relationship is still stamped now.

- 4b13348: An entity listing's operation has `start` and `end` only when Core reads them: both non-empty, and no search (`query`). Core ignores a lone `start` or `end` and lists as if neither were sent, and a search reads every match, but the proxy still described the range. A rule that checked `start` could be passed with a lone `start` (`?start=2026-01`), or with a search, and Core then returned what the rule meant to keep out. Tag listings are unchanged: Core reads either end alone there.
- 51790bd: A transaction's `adjustEntity` refuses a condition the entity doesn't define with `400 INVALID_CONDITION`, as the standalone adjust and a transaction's `updateEntity` already did. When the entity had no `adjustmentConditions`, the transaction dropped the condition and applied the adjustment unchecked, so a check the caller relied on, such as `hasStock`, never ran.

  **Behaviour change:** a transaction that sent a condition to such an entity used to succeed, and now fails with `400` and writes nothing. Remove the condition, or define `adjustmentConditions` for the entity.

## 2.0.0-dev.15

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

- 22a386f: Load entity configs from subdirectories of `configDir`, so related entities
  can be grouped, e.g. `monorise/configs/payment/order.ts`. `monorise dev`,
  `monorise build` and `monorise devtool` all pick them up. Files named
  `index.ts` and anything starting with `.` are skipped at every level. Generated
  imports are named after the entity rather than the file, so files in different
  directories can share a file name. A duplicate entity name now reports both
  files.

  **Behaviour change:** before, only the files directly in `configDir` were
  loaded, so a subdirectory could hold shared schemas or helpers. Now every `.ts`
  file at any depth (except `index.ts`) must default export an entity config, and
  `monorise build`/`dev` fails on one that doesn't, naming it. Move shared modules
  outside `configDir` before upgrading.

  Also fixed: an entity named like a reserved word or a name the generated file
  declares (`class`, `new`, `default`, `config`, `z`) generated invalid code; the
  generated import names now end in `Config`. A symlinked config file whose target
  is missing now fails with an error that names the link, instead of `ENOENT`.

- 160c6f2: `useExecuteTransaction`'s `mutate` takes operations: `mutate(operations, opts?)`. A submit handler can now build them from the values it was just given, instead of the hook sending the operations from its last render. `mutate(opts?)` still sends the hook's own operations, and the hook's operations are now optional: `useExecuteTransaction()`.

  A call's loading state and errors show on the hook that made it, whatever operations it sent. A hook with operations keys its state by them, as before. A hook without them keys it by a key of its own, exposed as `requestKey`, and drops an error stored under that key when it unmounts, or when a call still running then fails.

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

- 6254a8b: `monorise build` and `monorise dev` now run the mutual config checks. The shipped CLI had its own copy of the config generator without them. The checks existed only in a second copy the CLI didn't use. There is now one generator.

  A build fails when two different mutual configs are wired for the same entity pair, when a mutual's declared `entities` don't match how it's wired, or when a hand-built mutual config sets `asEntity` with a missing or independent `mutualDataSchema`.

  **A project with conflicting mutual configs for one pair now fails to build.** Before, the build passed. Use the same `createMutualConfig` instance on both sides.

  The generated files are otherwise unchanged.

- 323ce22: Deleting an entity frees its unique values at once. `DELETE /entity/...` and a transaction's `deleteEntity` now delete the entity's `UNIQUE#` rows in the same transaction, so creating another entity with the same unique value straight after the delete succeeds. Before, the rows were removed later by replication, so that create failed with `UNIQUE_VALUE_EXISTS`.

  - A row is deleted only while the entity owns it. A delete of a type with unique fields reads the entity strongly consistently first. A transaction's `deleteEntity` also reads the entity's `UNIQUE#` rows and deletes only those it owns, so an entity holding a value another entity owns, such as one it had before the field was made unique, can still be deleted in a transaction.
  - If another request writes one of those rows at the same moment, `DELETE /entity/...` answers `409 TRANSACTION_CONFLICT`, as creates and updates do. Retrying is safe.
  - Replication's clean-up after a delete now removes a replica only while it still belongs to the deleted item. Its index can lag, and the freed unique row may already belong to another entity.
  - A single transaction that deletes an entity and creates another with the same unique value now fails as two writes to one item (`400 TRANSACTION_VALIDATION_ERROR`). Before, it failed as `409 TRANSACTION_FAILED`. Split it into two calls. A transaction's `deleteEntity` uses one more item per unique value the entity holds.

- bcb5d8d: `forceFetch` on `useEntity`, `useEntityByUniqueField`, `useEntities` and `useMutuals` reads again once each time a component mounts, and again when what the hook reads changes, such as its ID, `params`, `limit` or `customUrl`. It used to read on every render when the options were written inline, e.g. `useEntity(type, id, { forceFetch: true })`, and each answer caused the next render and read, without end. `useTaggedEntities` already behaved this way. Meanwhile each hook shows what was read before, so `forceFetch` is a refetch on mount that keeps the cached data visible.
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

- 142ed6b: Proxy rules see the whole page a listing reads. They can now cap `limit` and check a tag listing's `query`.

  - A tag listing carries its `query`, `limit` and `lastKey`. An entity listing and a relationship listing carry `limit` and `lastKey`.
  - `limit` is the number Core reads. A value that isn't a number comes through as `NaN`.
  - Without a `limit`, Core returns every match. A `limit` of `0` caps nothing, so it's absent too. A search (`query` on `GET /entity/:type`) and a chain query are read in full, so they carry no `limit` or `lastKey`. A search's `query` is trimmed, as Core trims it: a blank one isn't a search to Core, so it's absent and the listing carries its page. A tag listing's `query` is left out when it sends `start` or `end`, since Core then ignores it.
  - Rules can't decode `lastKey`, and don't need to: DynamoDB refuses a `lastKey` from another tag, group, range, `byEntityId` or entity type. New Core tests check this against LocalStack.

- 31f5177: An older copy of an entity no longer replaces a newer one this client already got from the server. Reads can return an older copy because an index lags, or because a fetch straight after a save reads the copy from before it.

  - `getEntity` and `useEntity` keep the newer copy, for forced fetches and `customUrl` fetches too. They now return the copy they keep. Before, a stale fetch overwrote the entity in the cache.
  - `useTaggedEntities` shows the newer copy. Before, its list took the index's copy even when the cache kept a newer one.
  - `useEntityByUniqueField` keeps the newer copy, through a `customUrl` too.
  - `useMutuals` items take the newer copy's `data` and `updatedAt` when it's newer than the item's `updatedAt`. Their relationship fields are kept.
  - The client counts a copy as the server's when it comes from a write, `getEntity`, a tag list or a unique lookup, because their `updatedAt` is the entity's version. A response from a `customUrl` may have any shape, so it doesn't count. A mutual's `updatedAt` can be the time its link was made, so mutuals don't count. Local changes don't count either, so a fetch still replaces them. A remembered copy counts only while the store still holds the entity, so an app that clears the store (on sign-out, say) doesn't get copies from before it back.

- 0bf1ab6: Refreshing a mutual list drops a relationship that has gone. `refetch()` and `forceFetch` used to merge the fresh list into the cached one, so a relationship removed elsewhere stayed until the page reloaded. A read from page one now replaces the list, and `listMore()` still adds the next page. A refresh made while `listMore()`, or another read of the list such as `useMutualSocket`'s, is loading waits for it, then reads page one.

  A read straight after a change can lag it. So for 30 seconds, a relationship this client added keeps showing, and one it removed stays out, even if the refetch doesn't reflect the change yet. This covers `createMutual`, `deleteMutual`, a transaction's mutual operations, `createEntity` with a relationship field, `deleteEntity` and the local mutual actions. A refresh now also drops a relationship added only locally once those 30 seconds have passed, unless the server has it.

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

## 2.0.0-dev.14

### Patch Changes

- 5831d85: `getEntity` and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do.

  - A fetch older than a copy this client's fetches or writes already got from the server, from a lagging replica or a race with a write, leaves the lists alone. So does a fetch or upsert through a `customUrl`, or any response without a data object.
  - A `getEntity` through a `customUrl` no longer shares its in-flight request with a plain `getEntity` for the same entity.
  - A list whose copy already holds the same data isn't replaced, so a repeat fetch doesn't re-render it.

- 914baec: The tag worker takes a lock that has expired but that DynamoDB hasn't deleted yet. A lock left behind by a crashed or timed-out worker no longer fails every later event for that entity until TTL removes it.

  - The lock expires 5 seconds after the worker's Lambda deadline, so a timed-out worker's event finds it free on a later retry. Without a Lambda context it lasts 15 minutes, Lambda's longest timeout.
  - `createLock` returns an owner token, and `deleteLock` given that token releases the lock only while that owner holds it.

- 068a3c2: Transaction results for `updateEntity`, `adjustEntity` and `updateMutual` now read the committed item strongly consistently, so they no longer return the values from before the commit. `mutualService.getMutual` accepts `consistentRead`.

## 2.0.0-dev.13

### Patch Changes

- The dev pre-releases now include main's core 4.11.1 unique field fixes:

  - Upserting an existing entity checks a changed unique value for conflicts and moves its claim to the new value. A clash answers `409`, as on create and update.
  - Changing an entity's unique value no longer releases a claim that another entity owns.
  - An update or upsert that sends a unique field reads the entity strongly consistently.
  - A create that clashes on a unique value names the right field when another unique field is missing from the payload.

## 2.0.0-dev.12

### Patch Changes

- 98f8074: Tag refresh reloads from the first page and resets pagination; loading more still appends. Matching entities just created by the same client can appear on a first read while the tag index catches up.
- 7193fff: - A unique-field lookup preserves a newer cached entity when its replicated row is stale.
  - The tag worker acknowledges events for entities that no longer exist and releases its lock after processing failures.

## 2.0.0-dev.11

### Patch Changes

- 2412f02: Restore the devtool schema reference's original field-name styling while
  keeping fields clickable, improve suggested values for common person and
  organisation fields, and clarify that manual connections accept any API key.

## 2.0.0-dev.10

### Minor Changes

- 0123161: Make entity and mutual schema field names clickable so missing fields can be
  added to the JSON editor with suggested values, and add an ISO timestamp
  shortcut for timestamp fields.

## 2.0.0-dev.9

### Minor Changes

- 845864c: Allow a devtool user to connect to a Monorise Core URL with a manually shared
  API key from the dashboard. The key is cleared from the password field after
  submission, retained only by the local Node process, and represented in the
  browser by a fingerprint.

## 2.0.0-dev.8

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

## 2.0.0-dev.7

### Minor Changes

- 6450a7d: Core's remaining resources get readable names with the `<app>-<stage>-<id>` prefix: the API (`shop-prod-core-api`), the event bus (`shop-prod-core-bus`) and its rules (`shop-prod-core-mutual-rule`, …), the alarm topic (`shop-prod-core-alarms`), and, when enabled, the WebSocket API (`shop-prod-core-websocket`) and its functions (`shop-prod-core-ws-connect`, …).

  On existing stages:

  - **The APIs are renamed in place.** Their URLs don't change.
  - **The bus and its rules are replaced.** Rules added to the bus outside the SST config aren't recreated.
  - **The alarm topic keeps its name.** SNS can't rename a topic, and a new one would drop the subscriptions added to receive alarms.
  - **The WebSocket functions are replaced** under the new names.

## 2.0.0-dev.6

### Minor Changes

- 794daee: `QFunction` names its resources the way Core does: `new QFunction('send-email', …)` in app `shop` on stage `prod` creates `shop-prod-send-email-queue`, `shop-prod-send-email-dlq` and `shop-prod-send-email-processor`. Pass `name`, `queueName` or `dlqName` to choose your own. A default name longer than AWS allows (64 characters for a function, 80 for a queue) falls back to SST's generated name.

  A `QFunction` deployed before this had generated names. On its next deploy, its queues and function are replaced under the new names. Messages still in the old queues are deleted with them, so redrive or clear the dead-letter queue first. The function keeps logging to its existing log group.

  The SST docs gain "Naming your own resources", on naming the other SST components an app adds, and what to check before renaming one that already exists.

## 2.0.0-dev.5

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

## 2.0.0-dev.4

### Minor Changes

- cc0e9d8: Core's resources share one prefix, `<app>-<stage>-<id>`, app first as in SST's generated names, so a stage's resources sort together: `shop-prod-core-table`, `shop-prod-core-mutual-queue`, `shop-prod-core-mutual-dlq`, `shop-prod-core-replicator-dlq`, `shop-prod-core-app-handler`. Before, the table and queues had generated names such as `shop-prod-corecoretableTable-abcdefgh`, and the functions were named `prod-shop-core-…`.

  - **New stages** get the new names.
  - **Existing stages keep their table.** AWS can't rename a table, and a new name would replace it with an empty one.
  - **Existing stages' queues are replaced** with new ones under the new names on the next deploy. Messages still in the old queues are deleted with them: redrive or clear the dead-letter queues first, and deploy while the app is quiet.
  - **Existing stages' functions are replaced** under the new names, and keep logging to their existing log groups. If an entity uses `search`, the search index is rebuilt once. Core's dashboard and `QFunction`'s DLQ alarm are renamed the same way.

  `QFunction` accepts `queueName` and `dlqName`. Without them, its queues keep SST's generated names.

## 2.0.0-dev.3

### Major Changes

- 50a993d: Conflicts answer 409 everywhere.

  - **Breaking:** a taken unique value (`UNIQUE_VALUE_EXISTS`) on create, update or upsert answers `409`, as it already did in transactions. It was `400` on create and update, and an unhandled `500` on upsert.
  - When DynamoDB cancels a write because another request wrote the same items at the same time, such as two creates claiming one unique value, Core answers `409 TRANSACTION_CONFLICT` instead of a `500`. Retrying is safe. This covers entity creates and updates, and relationship writes.

### Minor Changes

- 71b967c: - Mutation actions and hooks' `mutate` resolve `{ error }` with a `RequestError`: the same `Error`, now with the server's `status`, `code` and `data` when it answered, so detecting e.g. `409 UNIQUE_VALUE_EXISTS` needs no cast. `RequestError` is exported.
  - `useTaggedEntities` waits while any value in `params` is `undefined`, such as a group that comes from data not loaded yet, instead of fetching without it. It also no longer throws when called without `params`.

### Patch Changes

- 638323c: `monorise init` points the `#/monorise` alias at `.monorise/config.ts` instead of `.monorise/index.ts`. With Vite 8 (Rolldown), importing `index.ts` named a shared client chunk `.monorise-<hash>.js`, which static servers that skip dot-files answered with 404. Existing projects can make the same one-line change; see the FAQ.
- a4e7abf: A transactional `createMutual` can link to an entity created by a `createEntity` in the same transaction. It used to read both entities from the table before the commit, so it couldn't find the new one.

## 2.0.0-dev.2

### Patch Changes

- The dev pre-releases now include everything released from main up to base 4.8.0 and core 4.11.0: indexed search, warnings instead of failures for removed analytics fields, mutual traces behind `MONORISE_DEBUG`, and the CloudWatch dashboard off by default. API key search checks now cover an entity's indexed `search` fields, not only `searchableFields`. Base, cli and sst stay a minor above main's releases, since dev adds API key policies, the proxy template and the `default` policy placeholder on top of them.

## 2.0.0-dev.1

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

### Patch Changes

- ad110bf: `createProxyHandler` fixes from early use:

  - Every response carries `cache-control: private, no-store` unless Core set its own, so a CDN never serves one user's response, or a cached error, to the next user of the same URL.
  - A throw from `authenticate`, `caller` or a rule answers 500 `PROXY_ERROR` naming what threw, and logs the error, instead of escaping `handle()`.
  - An `update` or `adjust` that names a condition carries it as `condition`, from `$condition` or a transaction entry's `condition`, so a rule can require one.
  - `@monorise/proxy` declares its repository, which npm's provenance check needs: `3.2.0-dev.0` failed to publish without it.

## 1.15.0-dev.0

### Minor Changes

- 573d047: Add `createProxyHandler` to `monorise/proxy`: your app's server route in front of Monorise Core, in one file.

  - **Per-user rules:** each request is described as operations (entity get, list, create, update, adjust and delete; relationship read and writes, including relationship fields, the entities `asEntity` creates and every transaction entry; custom routes) and checked against rules before it reaches Core. An adjust is its own action, so a rule written for update values never approves one. Rules are strict by default, with `'*'` fallbacks and `allow`/`deny` helpers; `rules: { '*': allow }` lets the key alone decide.
  - **Several kinds of caller:** `authenticate` reads the session, `caller` picks an entry in `callers`, and each entry has its own API key, rules and custom-route rules.
  - **Safe forwarding:** only `content-type`, `accept`, `accept-language` and `x-request-id` are forwarded, with the caller's `x-api-key`; cookies, `authorization` and client-sent keys never reach Core. Core's response passes through unchanged.
  - **Any framework:** `handle(request)` takes a web-standard `Request`, with `GET` to `DELETE` aliases for Next.js. `checkRequest(request)` runs every step but forwarding, for testing rules.
  - **Typed:** rule tables, operations and payloads are typed from the generated `Entity`, `EntitySchemaMap` and `mutualData` names.

  `monorise init` now generates `app/api/core/[...path]/route.ts` with `createProxyHandler`, plus a WebSocket ticket route, instead of `proxy-request.ts` and `[...proxy]/route.ts`. Existing projects keep their files; see the [Proxy](https://monorise.dev/proxy) guide to move.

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

## 1.15.1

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

## 1.15.0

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

- b56896a: Removing an entity, a named mutual or a field no longer fails the build with "Supply an explicit analytics migration", which pointed to a mechanism that doesn't exist. It prints a warning saying what happens to the data already written. Changing a field to an incompatible type still fails, with guidance: add a field with a name the dataset has never used. The manifest now remembers removed columns, so a removed field or dataset that comes back with a different type fails too.
- 33fb123: The built-in CloudWatch dashboard is now disabled by default, because each dashboard adds cost. Set `cloudwatchDashboard: { enabled: true }` to keep it, for example `cloudwatchDashboard: { enabled: $app.stage === 'production' }`. **Breaking:** stages that relied on the old default will have their dashboard destroyed on the next deploy unless they opt in.
- ad97d54: Core's `[MONORISE_DEBUG]` traces of mutual reads and writes, some of which printed mutual payloads, now log only when the `MONORISE_DEBUG` environment variable is set. Internal server errors are still always logged. The create-entity error log no longer prints request headers, which included the caller's `x-api-key`.

## 1.14.1

### Patch Changes

- 0ba233b: Return `useMutuals`' `mutuals`, and `useTaggedEntities`' and `useEntities`' `entities`, in the same render as the store's data.

  Each hook copied the store's map into its own array state from a `useEffect`, so the array trailed `isFirstFetched` and the `…Map` by one render. On the render where a list finished loading, `isFirstFetched` was already `true` while the array was still `[]`. A page that shows an empty state or "not found" for an empty loaded list rendered and committed that state, then rendered again once the effect had copied the data. React re-renders before the browser paints, so it wasn't visible. But it was a wasted render, and any effect inside that state ran: a redirect on an empty list, for example. That pushed apps to read the map instead.

  The arrays are now built from the store's map during render, memoised on the map, so they never lag the map or `isFirstFetched`. `useEntities` still returns the search results while a query is set, and clearing the query still stops it searching.

  Behaviour changes:

  - **Array identity now follows the store's map, not the data.** An array keeps its identity until the store replaces its slice's map, which it does on any write to the slice. That includes a refetch or `forceFetch` that returns identical data, a `getEntity` for an entity already listed, a tag list writing the same entities, and a websocket echo. The removed effects compared contents with `JSON.stringify` and kept the old array through those. An effect keyed on one of these arrays, such as one that resets a selection or fires analytics, now runs again after each of them. Key it on what it reads (ids, a count, a field) if that matters.
  - **`useEntities`' `entities` is an array from the first render**, rather than `undefined` until its first effect ran. Use `isFirstFetched` to tell "not loaded yet" from "loaded and empty".

## 1.14.0

### Minor Changes

- fadf4aa: Add mutation hooks for entity, mutual, and transaction writes.

  Each hook binds its mutation target and exposes `mutate`, `isLoading`, `error`,
  `clearError`, and `requestKey`. State is shared with matching direct actions and
  transaction operations, so components no longer need to derive keys and call
  `useLoadStore` or `useErrorStore` themselves.

  All writes now receive a unique HTTP request key by default. This prevents
  concurrent creates, edits, adjustments, deletes, and mutual writes to the same
  target from being implicitly deduplicated. Pass the same explicit
  `opts.requestKey` to intentionally share an in-flight write.

  Target-specific `createMutual` hooks include the target `entityId` in their
  loading/error key, so separate links from the same source have precise mutation
  state. The previous four-argument key is still driven for backwards
  compatibility; new code should pass the target ID as the fifth argument.

## 1.13.2

### Patch Changes

- da48685: Stop handing a settled request back to the next caller with the same request key.

  `makeRequest` shares an in-flight request with any caller using the same key, which is right while the request is in flight (a double-clicked Save sends once). But the entry was only removed by `endLoading`, 500 ms after the request settled. A retry within that window got the failed request's rejected promise back, so the retry was never sent: a user pressing Try again straight after a network error saw it fail again.

  Now `startLoading` drops a request from `ongoingRequests` as soon as it settles, checked by identity so a newer request under the same key is never removed. `endLoading` keeps its 500 ms delay for the loading indicator only, and no longer touches request dedupe; its `skipDedupe` option is deprecated and ignored.

## 1.13.1

### Patch Changes

- 8d61c67: Stop `executeTransaction` from de-duplicating its HTTP call by operation shape.

  `executeTransaction` derived the request key from the operations alone, and `makeRequest` hands any caller with a matching key the in-flight promise instead of issuing a second request. That is correct for idempotent reads, and for a double-clicked Save. It is wrong for a transaction, which is a batch of non-idempotent writes: two structurally identical batches issued close together share a key, so the second caller awaits the first call's promise, is told it succeeded, and its operations are never sent.

  Concretely, a UI recording three scores — each a `createEntity(event) + adjustEntity(score, <id>)` pair, so every batch has the identical shape — ended up with one.

  **This is a behaviour change.** If you were relying on the previous collapse to absorb rapid duplicate submissions, that no longer happens implicitly; pass an explicit `opts.requestKey` to opt back in.

## 1.13.0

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

## 1.12.0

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

## 1.11.0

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

## 1.10.0

### Minor Changes

- 312916e: Add an `executeTransaction` action to `@monorise/react` that auto-updates the local cache from `coreService.executeTransaction`'s result, matching the cache guarantees `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` already give a single-entity call.

  Previously, `coreService.transaction` (the atomic multi-entity write backed by `TransactionService.executeTransaction`) had no action-layer wrapper — a transactional write left the local store untouched, forcing callers to hand-roll cache patching or force a refetch. The new `executeTransaction` action folds each result entry back into the store: entity `dataMap`, mutual lists, and tag slices.

  Along the way:

  - Renames the client-side service method from `transaction` to `executeTransaction`, matching `TransactionService.executeTransaction`'s own name and this codebase's verb-first action convention (`createEntity`, `editEntity`, ...).
  - Fixes `core.service.ts`'s call using a hardcoded `requestKey: 'transaction'`, which let concurrent calls collide on one shared loading/error slot. Every transaction operation already carries a real, deterministic key via the same convention `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` use (`getEntityRequestKey(mode, entityType, entityId)`), so there's never a need to invent one — a new shared `getTransactionOperationRequestKey` helper (`helpers/transactional.ts`) derives it per operation, for both the underlying HTTP call's own key and each operation's individual loading/error signal (so a component checking a specific entity via `useLoadStore`/`getError` sees "mutating" during a transaction exactly as it would during a standalone call on that entity).
  - Extracts `createEntity`'s mutual-store population into a shared `populateMutualsForCreatedEntity` helper, so an entity created via `executeTransaction` also appears in already-loaded mutual lists — previously only the standalone `createEntity` action did this.
  - Extends `TransactionResultEntry` (`@monorise/core`) with optional `createdAt`/`updatedAt`, populated in `TransactionService`'s `processOperation`, so the client can build a proper `CreatedEntity`-shaped cache row for `createEntity` results and bump timestamps for `updateEntity`/`adjustEntity` results.

## 1.9.0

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

## 1.8.0

### Minor Changes

- 2966137: Add link prop to MonoriseCoreArgs to forward extra SST links to the app handler Lambda

## 1.7.0

### Minor Changes

- 837c455: Add opt-in Athena analytics with schema-generated entity and mutual datasets, durable history, daily current-state materialization, point-in-time backfill, named query API, deployment-managed views, and scheduled Iceberg models.

## 1.6.4

### Patch Changes

- eac60b7: fix: stop entity edits overwriting flipped mutual data, and propagate updates to chained mutual slices

## 1.6.3

### Patch Changes

- e58c9a8: Keep the React transactional builder browser-safe.

  - `@monorise/react` no longer re-exports `transactional` from `@monorise/core`,
    so browser bundles no longer pull in server-only Core code (AWS SDK, `fs`,
    `async_hooks`). React exposes its own builder with the same wire format.
  - The unified `monorise` root no longer exports `transactional` (the name is
    ambiguous between the Core and React copies). Use `monorise/core` on the
    server or `monorise/react` in the browser instead. All other root exports
    are unchanged.

## 1.6.2

### Patch Changes

- 90a45e2: Generate an application-owned `X_API_KEY` secret for backend proxies instead of embedding the selected Core API key in the Next.js environment.
- ee44ed4: Return 404 instead of 500 when a named function update condition targets a missing entity.

## 1.6.1

### Patch Changes

- 90e7486: Release CLI custom route generation fixes in the unified package.

## 1.6.0

### Minor Changes

- 7a95a4e: Add transactional writes for atomic multi-entity operations

  - `POST /core/transaction` endpoint for atomic multi-entity operations
  - Supports createEntity, updateEntity, adjustEntity, deleteEntity in single DynamoDB TransactWriteItems call
  - All-or-nothing: if any operation fails, entire transaction rolls back
  - Events (ENTITY_CREATED, ENTITY_UPDATED, ENTITY_DELETED) published only after commit succeeds
  - Condition support: adjustmentConditions and updateConditions work within transactions
  - React SDK: `transaction()` function for frontend usage
  - DynamoDB limit enforced: max 100 items per transaction

## 1.5.0

### Minor Changes

- 6488933: Add named conditions system for conditional entity writes

  - `adjustmentConditions`: server-defined preconditions for `adjustEntity`. `$condition` required when defined. Condition functions receive `(data, adjustments)`.
  - `updateConditions`: server-defined preconditions for `updateEntity`. `$condition` always optional. Condition functions receive `(data)`.
  - Clients send a condition name (`$condition: 'withdraw'`), server resolves to DynamoDB ConditionExpression. Raw operators never exposed to frontend.
  - Deprecates `adjustmentConstraints` (backward compatible — falls back automatically when no `adjustmentConditions` is defined).
  - **Breaking (security):** raw `$where` on `updateEntity` is now rejected by default (`INVALID_CONDITION`, 400) instead of silently accepted with a warning. Opt in per entity with `allowLegacyWhere: true` (not recommended) or migrate to named `updateConditions`.

## 1.4.0

### Minor Changes

- 78c369d: Enhanced CLI init command with full project scaffolding and example page

  The `npx monorise init` command now creates a complete monorepo setup:

  - Creates apps/ and services/ directory structure
  - Scaffolds Next.js app in apps/web/
  - Installs SST v4, monorise, hono, and zod
  - Creates services/core/routes.ts with Hono app template
  - Generates sst.config.ts with monorise module
  - Configures monorise.config.ts with customRoutes
  - Sets up tsconfig path aliases
  - Creates example page.tsx demonstrating useEntities and createEntity
  - Generates a starter Team entity and a shared createMutualConfig
    (monorise/mutuals/team-membership.ts), demonstrating a User <-> Team mutual
    relationship
  - Runs initial monorise build

  Simplified imports:

  - `monorise dev`/`monorise build` now also generate `.monorise/index.ts`
    (re-exporting `.monorise/config.ts`), so generated types can be imported via
    `#/monorise` instead of `#/monorise/config`. The longer path keeps working
    for backward compatibility.

  Documentation updates:

  - Updated messaging to emphasize time-to-production
  - Added "Ship in Hours" benefit
  - Simplified getting started guide

  Bug fix:

  - Fixed www/package.json version field

## 1.3.0

### Minor Changes

- 2060848: Add a `cloudwatchLogRetention` option to configure log retention for Monorise core Lambda functions.
- 07842ff: Add a `cloudwatchDashboard` option to make the built-in CloudWatch dashboard toggleable. Set `cloudwatchDashboard: { enabled: false }` to skip creating the dashboard — useful for test and personal stages where the dashboard would only add cost. Defaults to enabled, so existing stages are unaffected. Note: disabling it on a stage where the dashboard already exists will destroy the dashboard on the next deploy.

## 1.2.1

### Patch Changes

- a1b26e2: Fix `flipMutual` so the flipped-side mutual cache entry's `data` describes the correct entity. Previously the flipped record reused the original side's `data`, which made `useMutuals` on the opposite view briefly render the wrong entity's fields after `createMutual`/`editMutual`/`upsertLocalMutual`/`createLocalMutual` — until a refresh refetched that side from the server.
- 6f690cc: Fix `useEntities` so that content-only edits propagate to the local `entities` snapshot. Previously the effect only called `setEntities` when `dataMap.size !== entities?.length`, so an edit that mutated an entity in place (same id, new field values) was silently ignored and the consumer kept rendering stale data until a full reload. The comparison now also walks `dataMap` and falls back to a JSON content compare, matching the existing behavior of `useMutuals`.

## 1.2.0

### Minor Changes

- 04f6713: Add `createMutualConfig` for centralized mutualData schema validation. Define a Zod schema once for mutual relationships and reference it from both entity configs. Validates mutualData on create, update, and processor output.

## 1.1.1

### Patch Changes

- a582fe6: Fix `editEntity` and `adjustEntity` so they re-bucket an entity across already-loaded tag slices instead of only patching its data in place. Previously, changing a field that a tag's `processor` derives its `group`/`sortValue` from (e.g. an anomaly's `status`) left the entity sitting in its old tag group with stale membership — so `useTaggedEntities` kept showing, say, a `resolved` item in the `open` list until the backend tag processor caught up and a refetch ran. Both actions now run each tag's `processor` against the updated data and, per loaded slice, keep/add the entity where it now matches and remove it where it no longer does (mirroring the add-only matcher already used by `createEntity`, extended with delete-on-mismatch). Query-filtered slices, which can't be evaluated client-side, still only patch an existing member in place.

  Additionally, `useTaggedEntities` now orders the loaded slice the same way the backend does — descending by the tag sort key `${sortValue}#${entityType}#${entityId}` (rebuilt client-side from the tag's `processor`, matching `ScanIndexForward:false`). Previously it returned entities in raw insertion order, so an optimistically added/updated entity appended to the end regardless of its `sortValue`. This re-orders only the loaded window; on a paginated list an item whose new `sortValue` belongs on an unfetched page may sit at the boundary until the next fetch (a per-user, self-healing approximation).

## 1.1.0

### Minor Changes

- 9d175ef: Add `ttl` config to `createEntityConfig` for setting a DynamoDB TTL on an entity (see `@monorise/base`/`@monorise/core` changes). Also, `monorise/sst`'s `SingleTable`/`MonoriseCore` now always use `expiresAt` as the DynamoDB TTL attribute and no longer accept `ttl`/`tableTtl` args — remove those from your sst config.

  Also fixes two related bugs: `Mutual#expiresAt` now returns epoch seconds instead of an ISO string (DynamoDB TTL requires epoch seconds), and `upsertEntity` no longer throws when called with an `entityId` that hasn't been created yet — it now falls back to creating the entity.

## 1.0.1

### Patch Changes

- 9e351bc: Loosen sst peer dependency from exact `4.7.3` to `^4.7.3` to allow newer minor/patch versions.

## 1.0.0

### Major Changes

- e6a935f: Upgrade to SST v4

  - Bumped `sst` peer dependency from `^3.16.3` to `4.7.3`
  - Fixed internal type leak in `QFunction` that referenced `.sst/platform` paths
  - Updated `examples/basic` to use SST v4 and the unified `monorise` package
  - Added migration guide at `docs/MIGRATE-SST-V4.md`

### Patch Changes

- 8e1333a: Fix MonoriseEntityConfig adjustmentConstraints minField/maxField defaulting to never when generic params are not specified

## 0.1.0

### Minor Changes

- b5a1fea: Add adjustEntity for atomic numeric updates on entity fields. Uses DynamoDB's native arithmetic expressions (SET field = field + delta) for race-condition-free concurrent writes. Useful for counters, accumulators, and real-time metrics.

## 0.0.5

### Patch Changes

- b59075f: Fix combined package DTS rewriting and CLI monorepo detection

  - build.js: Fix regex that missed rewriting some `@monorise/*` imports in `.d.ts` files (global regex `lastIndex` bug + missing double-quote patterns)
  - cli: Add `detectCombinedPackage()` that walks up directory tree for monorepo hoisting support, and generate correct module augmentation based on detection

## 0.0.4

### Patch Changes

- ca13559: Add limit param support to useEntities, with useState for stable tracking. Default params to { limit: 20 }. listMore respects the same limit. Add limit to CommonOptions for useMutuals and listMoreEntities.
- 9692fa3: Fix NaN limit in list-entities controller when limit query param is not provided

## 0.0.3

### Patch Changes

- eb14403: Add limit support to CommonOptions, listMoreEntities, and useEntities listMore for consistent pagination
- b59075f: Fix combined package DTS rewriting and CLI monorepo detection

  - build.js: Fix regex that missed rewriting some `@monorise/*` imports in `.d.ts` files (global regex `lastIndex` bug + missing double-quote patterns)
  - cli: Add `detectCombinedPackage()` that walks up directory tree for monorepo hoisting support, and generate correct module augmentation based on detection

## 0.0.2

### Patch Changes

- 7a29b6a: Auto-populate mutual store on createEntity so useMutuals reflects new entities without refresh
- 7a29b6a: Fix forceFetch option being ignored in useMutuals and useEntities hooks.

  - `useMutuals`: The useEffect guard `!isFirstFetched` prevented refetching even when `forceFetch: true` was passed. Now checks `!isFirstFetched || opts?.forceFetch`.
  - `useMutuals`: Added `refetch()` method to match useEntity, useEntities, and useTaggedEntities.
  - `useEntities`: Same `!isFirstFetched` guard fix — now honors `forceFetch` option.

- 7a29b6a: Fix tag processor type inference to use baseSchema shape instead of CreatedEntity<T>
- 7a29b6a: Add module augmentation for monorise/base combined package to fix type resolution
- 7a29b6a: Auto-propagate entity state to mutual and tag stores on create, edit, and delete
- 7a29b6a: Rewrite @monorise/\* imports to relative paths in combined package .d.ts files to fix type resolution

## 0.0.2

### Patch Changes

- 348c835: Add typesVersions field to fix TypeScript type resolution for subpath imports

## 0.0.1

### Patch Changes

- 5e8d320: Unified monorise package
