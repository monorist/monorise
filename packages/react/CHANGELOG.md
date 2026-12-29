# @monorise/react

## 9.0.0-dev.14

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

## 9.0.0-dev.13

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

- ccc4569: `useMutual` no longer goes blank for a moment, then requests its relationship again, each time the relationship list refreshes. `useMutual` and `useMutuals` shared one list in the store, and a refresh replaced it with page one, so a relationship on a later page (item 30 of a list read 20 at a time, say) dropped out of it.

  A relationship read on its own, by `useMutual` or `getMutual`, in the browser or on the server, is now kept beside the list under its own key, so reading it no longer adds it to the list `useMutuals` shows. `listMore()` pages still drop out on refresh. While a `useMutual` is mounted, a refresh of page one keeps its relationship, even one that moved to a later page. It goes once the server shows it's gone: the refresh read the whole list (no `lastKey`) and it isn't there, or the relationship or its entity was deleted, by this client or a live update. One kept on its own also goes when a read of it answers `404`. Once no `useMutual` shows it, the next refresh of page one drops it. A relationship kept this way has its own read time for `refetchAfterMs`: reading the list doesn't count.

## 9.0.0-dev.12

### Minor Changes

- 0ecc080: - **`useEntities` drops entities deleted elsewhere when it reads its list again**, with `refetch()`, `forceFetch` or `refetchAfterMs`. They used to stay until a reload. Only the IDs the page covers are checked, and entities never read from the server stay. A mounted `useEntity` whose entity is dropped returns `undefined`, not necessarily with an `error`. Such a read made while another list read of the type is loading now waits for it, instead of being handed its answer. It also reads again after an earlier list read failed, where it used to do nothing.
  - **A deleted entity no longer comes back from a read that lags the delete.** For 30 seconds after this client deletes it, a live event says it's gone or a list read finds it gone, lists, searches and unique lookups that still return it are ignored for that entity, unless it was created again.
  - **`useMutuals`, `useMutual` and `getMutual` take `latest: true`**, as `getEntity` does, to read the latest write. Such a read is no longer handed the answer of a plain one in flight. `params: { latest: true }` on a list gets that too.
- 38209d1: The query hooks take `refetchAfterMs`: when a component mounts, or what the hook reads changes, the hook reads again if the cached data was read from the server at least that long ago, showing the cached data meanwhile. Without it, a hook still reads once and keeps the data until `refetch()`.

  ```ts
  useEntities(Entity.USER, { limit: 20 }, { refetchAfterMs: 60_000 });
  ```

  It works on `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities`. It isn't a timer: nothing is read while the component stays mounted. Components reading the same data share its age. A list and its rows that mount together make one request, for the list. After a read that fails, the hook waits as long before trying again.

  `useMutual` also takes `forceFetch` and returns `refetch`, as the other hooks do, and `getMutual` takes `forceFetch`. **They used to ignore `forceFetch`, so if your app already passes it to them, they now read again**: `useMutual` on each mount, and `getMutual` on each call. Remove it where you don't want that.

## 9.0.0-dev.11

### Minor Changes

- e2b0677: Pages can now render on the server with their data, in any React framework. `createServerReader`, from the new `monorise/react/server` entry, reads entities, lists and relationships in a loader or server component by calling your own proxy, so the same sign-in and rules apply as in the browser. Pass its `serverData()` to `ServerDataProvider`, and `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities` render with it in the server's HTML and don't fetch it again in the browser. One visitor's data never enters the store the server shares between requests.

  `timeoutMs` limits how long each server read may hold up the page. For this, a proxy now exposes its `basePath`, and stops a read from Core when the request for it is given up. Code that builds its own object of the type `ProxyHandler`, rather than taking it from `createProxyHandler`, needs to add `basePath`.

### Patch Changes

- 4b0d66c: `useEntityByUniqueField` no longer sends its lookup again and again when the answer is an entity that has since changed the value, as when its unique row lags an edit. It asks once and shows nothing. `refetch`, another value or a new mount asks again. If the entity it found gives the value up and later takes it back, the hook shows it again.

## 9.0.0-dev.10

### Patch Changes

- 7a2bdfe: The packages no longer ship files that aren't theirs. `@monorise/sst` and `monorise` included about 384 generated files of SST's own source types, and the types of Monorise's tests and build config.

  `QFunction.subscribe` now declares its return type from your app's SST, as `ReturnType<sst.aws.Bus['subscribe']>` or that of `subscribeQueue`. It used to refer to the files that are gone.

  `@monorise/cli`'s `main` and `types` point to files that exist.

## 9.0.0-dev.9

### Patch Changes

- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 9.0.0-dev.8

### Minor Changes

- f257d38: A lookup by unique field can now read the latest write from React. Core accepts `?latest=true` on unique-field lookups (#445), but React couldn't send it: the service built the URL with no parameters, `useEntityByUniqueField` took no `latest`, and the store-level lookup wasn't exported. A plain lookup reads the unique value's copy, which Core updates a moment after each write, so a lookup right after a change kept returning the old copy.

  - `refetch({ latest: true })` on `useEntityByUniqueField` reads the entity's latest write, strongly consistently. `refetch()` with no argument, and `onClick={refetch}`, work as before. The hook's own `latest: true` sets how it reads; as on `useEntity`, add `forceFetch: true` to force a read on mount.
  - `getEntityByUniqueField(type, field, value, opts)` is exported. With `latest: true` it reads even when a copy is cached, and keeps the answer in the cache, as `getEntity` does.
  - A latest lookup, or one to a `customUrl`, isn't shared with a lookup in flight to another endpoint or without `latest`.

### Patch Changes

- 4b53417: An ephemeral send over a feed's connection is no longer dropped before the feed has a socket. Typing right after opening a conversation sent before the feed's first ticket had arrived, and that signal went nowhere. The same happened to a send made after a drop: it went to the socket that had just closed. The feed now sends only over a connected socket. Otherwise, including while a socket is still opening, it holds the message, up to the latest 100, and sends it once a socket is connected, so a socket that never opens loses nothing. Held messages can therefore arrive late, after a reconnect. Held sends are dropped when the feed unmounts.

  Also, the feed ignored nothing the socket manager reported before connecting: the manager reports `disconnected` as soon as a handler is added, which the feed took for a drop. Its first connect was counted as a failure and scheduled a retry, and a ticket renewal's socket was dropped as stale, so it never took over, and the old socket was left open. The feed now ignores states reported before it connects.

- 287a16d: React now remembers the server copies it gets from entity lists (`useEntities` and `listMore`), search results, live updates (`useEntityFeed` and `useEntitySocket`) and create responses, as it already did for writes, `getEntity`, tag lists and unique lookups. Before, a newer copy from one of those could be replaced by an older one read after it. For example, a live update showed version 3, then a forced `getEntity` read a lagging version 2 and replaced it.

  Each of those reads now also stores only the newest copy, judged by the copy's own version against the cached one, including `useEntitySocket`'s own list reads (its first page, `fetchMore` and the refresh on reconnect) and a create response that arrives after a live update. A list keeps a cached copy only when it's newer than the one it read, where it used to always keep the cached copy. A local change keeps the version of the copy it was made on: a newer server copy replaces it, and an older one, such as a lagging search result, doesn't, as for the other reads. Lists and searches through a `customUrl` behave as before: a list keeps a cached copy over the endpoint's row, whose shape may be partial.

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

## 9.0.0-dev.7

### Minor Changes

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

### Patch Changes

- 87c7da0: When `adjustEntity` is refused with a `409` (its condition failed), it now reads the entity again with `latest: true`. A 409 usually means another write just changed the entity, and the eventually consistent read it made before could still return the copy from before that write, so the screen kept showing a stale value. The strongly consistent read costs twice a plain one, and happens only on a conflict.
- 491c521: Entities no longer vanish from the React store.

  - **Snapshots:** `useEntities`' listing and `getMutual` rebuilt the entity map from a copy taken before their request, so an entity fetched or written while the request was in flight disappeared when it answered. Both now write into the store as it is when the answer arrives.
  - **Ranges:** a listing with `skRange` replaced the whole entity map with the rows in its range, so every other entity disappeared, including the ones `useEntity` and `useEntityByUniqueField` were showing. It now merges into the cache, and `useEntities` with `skRange` lists the cached entities whose IDs are in the range. A range read in full (no `lastKey`) still drops cached entities in the range that it didn't return.
  - **Duplicates:** `useEntities` listed every value in the map, so an entity looked up by unique field, which is also stored under its `field/value`, appeared twice. It now lists entities by ID only.

- d85fb0a: A live feed's refill, and `refetchMutuals`, read a relationship list again with the options its first page was read with (`limit`, `params`, `customUrl`). They read with no limit, and Core then returns every item, so on every connect a list opened with `{ limit: 50 }` came back whole, its entire history.
- d6982cc: `useEntityFeed` no longer re-reads every list it follows on each ticket renewal. It renews its ticket about every 28 minutes by opening a new socket, and since the feed catch-up change every connect refilled each loaded list the feed follows, so every open client re-read all of them every renewal, though nothing was missed. A renewal now opens the new socket before closing the old one. The old one keeps delivering until the new one opens, so no broadcast falls between them, and neither the refill nor `onConnected` runs.

  - If the old socket drops before the new one opens, the hook refills as after any reconnect, and calls `onConnected` with `isReconnect: true`.
  - If the new socket doesn't open, the old one keeps delivering, `isConnected` stays `true`, and the hook tries again a minute later.
  - The first connect and real reconnects refill as before.

- ef71a07: A deleted relationship no longer comes back in live clients.

  - **Core:** deleting a relationship gives its record an `expiresAt` (DynamoDB removes it later), which the stream reports as a change, so the WebSocket broadcast sent it as `mutual.updated` with the record's data. It now sends a change that leaves a relationship record expiring as `mutual.deleted` with no data, as Core's reads already treat such a record as gone. A link revived from a delete is sent as `mutual.created`. The record's later removal still sends `mutual.deleted`, which changes nothing.
  - **React:** `useEntityFeed` and `useMutualSocket` stored any `mutual.created` or `mutual.updated` that had data, so about a second after `deleteMutual` the link was back in the store until the next refetch. They now take a link whose data carries `expiresAt` as deleted, which also covers servers from before this change.
  - **Behaviour change:** code listening to raw WebSocket messages sees a deleted relationship as `mutual.deleted` rather than `mutual.updated`.

- 3a60299: `useEntityByUniqueField` now shows edits made after its lookup. A lookup stores the entity under its ID and under a `field/value` slot, and the hook read the slot, which edits, adjustments, transactions, deletes and live events don't update. So a page that read by unique field kept showing the pre-edit copy, and an entity after it was deleted, until it fetched again. The hook, and the cache check before a lookup, now read through to the entity's ID slot. When the entity was deleted, or no longer holds the value, they find nothing, and the lookup asks Core again.
- 057dbc6: `useEntities`' `refetch()` now reads again with the hook's `limit`. It passed only `skRange` and `all`, so a hook created with `{ limit: 20 }` refetched without a page size, and Core returned its default page instead of the 20 the hook asked for.

## 9.0.0-dev.6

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

- 4559cf5: Local copies no longer count as versions. `updateLocalEntity` and `upsertLocalMutual` stamped `updatedAt` as now, so the keep-newer checks in tag lists and unique lookups ignored a real server copy whose `updatedAt` was a moment earlier, and optimistic data stayed over the server's until a later change.

  - A local entity keeps the `createdAt` and `updatedAt` of the copy it replaces, so the next server read replaces it. With no copy before it, `updatedAt` is empty.
  - A read older than the server copy the local change was made on still leaves the local change in place.
  - An upserted local relationship keeps its link's ID, `createdAt`, `updatedAt` and `mutualUpdatedAt`, so anything ordered by them doesn't move. A new local relationship is still stamped now.

## 9.0.0-dev.5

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

- bcb5d8d: `forceFetch` on `useEntity`, `useEntityByUniqueField`, `useEntities` and `useMutuals` reads again once each time a component mounts, and again when what the hook reads changes, such as its ID, `params`, `limit` or `customUrl`. It used to read on every render when the options were written inline, e.g. `useEntity(type, id, { forceFetch: true })`, and each answer caused the next render and read, without end. `useTaggedEntities` already behaved this way. Meanwhile each hook shows what was read before, so `forceFetch` is a refetch on mount that keeps the cached data visible.
- 31f5177: An older copy of an entity no longer replaces a newer one this client already got from the server. Reads can return an older copy because an index lags, or because a fetch straight after a save reads the copy from before it.

  - `getEntity` and `useEntity` keep the newer copy, for forced fetches and `customUrl` fetches too. They now return the copy they keep. Before, a stale fetch overwrote the entity in the cache.
  - `useTaggedEntities` shows the newer copy. Before, its list took the index's copy even when the cache kept a newer one.
  - `useEntityByUniqueField` keeps the newer copy, through a `customUrl` too.
  - `useMutuals` items take the newer copy's `data` and `updatedAt` when it's newer than the item's `updatedAt`. Their relationship fields are kept.
  - The client counts a copy as the server's when it comes from a write, `getEntity`, a tag list or a unique lookup, because their `updatedAt` is the entity's version. A response from a `customUrl` may have any shape, so it doesn't count. A mutual's `updatedAt` can be the time its link was made, so mutuals don't count. Local changes don't count either, so a fetch still replaces them. A remembered copy counts only while the store still holds the entity, so an app that clears the store (on sign-out, say) doesn't get copies from before it back.

- 0bf1ab6: Refreshing a mutual list drops a relationship that has gone. `refetch()` and `forceFetch` used to merge the fresh list into the cached one, so a relationship removed elsewhere stayed until the page reloaded. A read from page one now replaces the list, and `listMore()` still adds the next page. A refresh made while `listMore()`, or another read of the list such as `useMutualSocket`'s, is loading waits for it, then reads page one.

  A read straight after a change can lag it. So for 30 seconds, a relationship this client added keeps showing, and one it removed stays out, even if the refetch doesn't reflect the change yet. This covers `createMutual`, `deleteMutual`, a transaction's mutual operations, `createEntity` with a relationship field, `deleteEntity` and the local mutual actions. A refresh now also drops a relationship added only locally once those 30 seconds have passed, unless the server has it.

## 9.0.0-dev.4

### Patch Changes

- 5831d85: `getEntity` and `upsertEntity` now update the entity's copies in loaded mutual lists, as `editEntity` and `adjustEntity` already do.

  - A fetch older than a copy this client's fetches or writes already got from the server, from a lagging replica or a race with a write, leaves the lists alone. So does a fetch or upsert through a `customUrl`, or any response without a data object.
  - A `getEntity` through a `customUrl` no longer shares its in-flight request with a plain `getEntity` for the same entity.
  - A list whose copy already holds the same data isn't replaced, so a repeat fetch doesn't re-render it.

## 9.0.0-dev.3

### Patch Changes

- 98f8074: Tag refresh reloads from the first page and resets pagination; loading more still appends. Matching entities just created by the same client can appear on a first read while the tag index catches up.
- 7193fff: - A unique-field lookup preserves a newer cached entity when its replicated row is stale.
  - The tag worker acknowledges events for entities that no longer exist and releases its lock after processing failures.

## 9.0.0-dev.2

### Minor Changes

- 71b967c: - Mutation actions and hooks' `mutate` resolve `{ error }` with a `RequestError`: the same `Error`, now with the server's `status`, `code` and `data` when it answered, so detecting e.g. `409 UNIQUE_VALUE_EXISTS` needs no cast. `RequestError` is exported.
  - `useTaggedEntities` waits while any value in `params` is `undefined`, such as a group that comes from data not loaded yet, instead of fetching without it. It also no longer throws when called without `params`.

## 9.0.0-dev.1

### Patch Changes

- The dev pre-releases now include everything released from main up to base 4.8.0 and core 4.11.0: indexed search, warnings instead of failures for removed analytics fields, mutual traces behind `MONORISE_DEBUG`, and the CloudWatch dashboard off by default. API key search checks now cover an entity's indexed `search` fields, not only `searchableFields`. Base, cli and sst stay a minor above main's releases, since dev adds API key policies, the proxy template and the `default` policy placeholder on top of them.

## 9.0.0-dev.0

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

## 8.5.0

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

## 8.4.1

### Patch Changes

- 0ba233b: Return `useMutuals`' `mutuals`, and `useTaggedEntities`' and `useEntities`' `entities`, in the same render as the store's data.

  Each hook copied the store's map into its own array state from a `useEffect`, so the array trailed `isFirstFetched` and the `…Map` by one render. On the render where a list finished loading, `isFirstFetched` was already `true` while the array was still `[]`. A page that shows an empty state or "not found" for an empty loaded list rendered and committed that state, then rendered again once the effect had copied the data. React re-renders before the browser paints, so it wasn't visible. But it was a wasted render, and any effect inside that state ran: a redirect on an empty list, for example. That pushed apps to read the map instead.

  The arrays are now built from the store's map during render, memoised on the map, so they never lag the map or `isFirstFetched`. `useEntities` still returns the search results while a query is set, and clearing the query still stops it searching.

  Behaviour changes:

  - **Array identity now follows the store's map, not the data.** An array keeps its identity until the store replaces its slice's map, which it does on any write to the slice. That includes a refetch or `forceFetch` that returns identical data, a `getEntity` for an entity already listed, a tag list writing the same entities, and a websocket echo. The removed effects compared contents with `JSON.stringify` and kept the old array through those. An effect keyed on one of these arrays, such as one that resets a selection or fires analytics, now runs again after each of them. Key it on what it reads (ids, a count, a field) if that matters.
  - **`useEntities`' `entities` is an array from the first render**, rather than `undefined` until its first effect ran. Use `isFirstFetched` to tell "not loaded yet" from "loaded and empty".

## 8.4.0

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

## 8.3.2

### Patch Changes

- da48685: Stop handing a settled request back to the next caller with the same request key.

  `makeRequest` shares an in-flight request with any caller using the same key, which is right while the request is in flight (a double-clicked Save sends once). But the entry was only removed by `endLoading`, 500 ms after the request settled. A retry within that window got the failed request's rejected promise back, so the retry was never sent: a user pressing Try again straight after a network error saw it fail again.

  Now `startLoading` drops a request from `ongoingRequests` as soon as it settles, checked by identity so a newer request under the same key is never removed. `endLoading` keeps its 500 ms delay for the loading indicator only, and no longer touches request dedupe; its `skipDedupe` option is deprecated and ignored.

## 8.3.1

### Patch Changes

- 8d61c67: Stop `executeTransaction` from de-duplicating its HTTP call by operation shape.

  `executeTransaction` derived the request key from the operations alone, and `makeRequest` hands any caller with a matching key the in-flight promise instead of issuing a second request. That is correct for idempotent reads, and for a double-clicked Save. It is wrong for a transaction, which is a batch of non-idempotent writes: two structurally identical batches issued close together share a key, so the second caller awaits the first call's promise, is told it succeeded, and its operations are never sent.

  Concretely, a UI recording three scores — each a `createEntity(event) + adjustEntity(score, <id>)` pair, so every batch has the identical shape — ended up with one.

  **This is a behaviour change.** If you were relying on the previous collapse to absorb rapid duplicate submissions, that no longer happens implicitly; pass an explicit `opts.requestKey` to opt back in.

## 8.3.0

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

## 8.2.0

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

## 8.1.0

### Minor Changes

- 312916e: Add an `executeTransaction` action to `@monorise/react` that auto-updates the local cache from `coreService.executeTransaction`'s result, matching the cache guarantees `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` already give a single-entity call.

  Previously, `coreService.transaction` (the atomic multi-entity write backed by `TransactionService.executeTransaction`) had no action-layer wrapper — a transactional write left the local store untouched, forcing callers to hand-roll cache patching or force a refetch. The new `executeTransaction` action folds each result entry back into the store: entity `dataMap`, mutual lists, and tag slices.

  Along the way:

  - Renames the client-side service method from `transaction` to `executeTransaction`, matching `TransactionService.executeTransaction`'s own name and this codebase's verb-first action convention (`createEntity`, `editEntity`, ...).
  - Fixes `core.service.ts`'s call using a hardcoded `requestKey: 'transaction'`, which let concurrent calls collide on one shared loading/error slot. Every transaction operation already carries a real, deterministic key via the same convention `createEntity`/`editEntity`/`adjustEntity`/`deleteEntity` use (`getEntityRequestKey(mode, entityType, entityId)`), so there's never a need to invent one — a new shared `getTransactionOperationRequestKey` helper (`helpers/transactional.ts`) derives it per operation, for both the underlying HTTP call's own key and each operation's individual loading/error signal (so a component checking a specific entity via `useLoadStore`/`getError` sees "mutating" during a transaction exactly as it would during a standalone call on that entity).
  - Extracts `createEntity`'s mutual-store population into a shared `populateMutualsForCreatedEntity` helper, so an entity created via `executeTransaction` also appears in already-loaded mutual lists — previously only the standalone `createEntity` action did this.
  - Extends `TransactionResultEntry` (`@monorise/core`) with optional `createdAt`/`updatedAt`, populated in `TransactionService`'s `processOperation`, so the client can build a proper `CreatedEntity`-shaped cache row for `createEntity` results and bump timestamps for `updateEntity`/`adjustEntity` results.

## 8.0.0

### Patch Changes

- Updated dependencies [837c455]
  - @monorise/base@4.4.0

## 7.1.2

### Patch Changes

- 86708be: fix: stop entity edits overwriting flipped mutual data, and propagate updates to chained mutual slices

## 7.1.1

### Patch Changes

- e58c9a8: Keep the React transactional builder browser-safe.

  - `@monorise/react` no longer re-exports `transactional` from `@monorise/core`,
    so browser bundles no longer pull in server-only Core code (AWS SDK, `fs`,
    `async_hooks`). React exposes its own builder with the same wire format.
  - The unified `monorise` root no longer exports `transactional` (the name is
    ambiguous between the Core and React copies). Use `monorise/core` on the
    server or `monorise/react` in the browser instead. All other root exports
    are unchanged.

## 7.1.0

### Minor Changes

- 7a95a4e: Add transactional writes for atomic multi-entity operations

  - `POST /core/transaction` endpoint for atomic multi-entity operations
  - Supports createEntity, updateEntity, adjustEntity, deleteEntity in single DynamoDB TransactWriteItems call
  - All-or-nothing: if any operation fails, entire transaction rolls back
  - Events (ENTITY_CREATED, ENTITY_UPDATED, ENTITY_DELETED) published only after commit succeeds
  - Condition support: adjustmentConditions and updateConditions work within transactions
  - React SDK: `transaction()` function for frontend usage
  - DynamoDB limit enforced: max 100 items per transaction

## 7.0.0

### Minor Changes

- 6488933: Add named conditions system for conditional entity writes

  - `adjustmentConditions`: server-defined preconditions for `adjustEntity`. `$condition` required when defined. Condition functions receive `(data, adjustments)`.
  - `updateConditions`: server-defined preconditions for `updateEntity`. `$condition` always optional. Condition functions receive `(data)`.
  - Clients send a condition name (`$condition: 'withdraw'`), server resolves to DynamoDB ConditionExpression. Raw operators never exposed to frontend.
  - Deprecates `adjustmentConstraints` (backward compatible — falls back automatically when no `adjustmentConditions` is defined).
  - **Breaking (security):** raw `$where` on `updateEntity` is now rejected by default (`INVALID_CONDITION`, 400) instead of silently accepted with a warning. Opt in per entity with `allowLegacyWhere: true` (not recommended) or migrate to named `updateConditions`.

### Patch Changes

- Updated dependencies [6488933]
  - @monorise/base@4.3.0

## 6.0.1

### Patch Changes

- a1b26e2: Fix `flipMutual` so the flipped-side mutual cache entry's `data` describes the correct entity. Previously the flipped record reused the original side's `data`, which made `useMutuals` on the opposite view briefly render the wrong entity's fields after `createMutual`/`editMutual`/`upsertLocalMutual`/`createLocalMutual` — until a refresh refetched that side from the server.
- 6f690cc: Fix `useEntities` so that content-only edits propagate to the local `entities` snapshot. Previously the effect only called `setEntities` when `dataMap.size !== entities?.length`, so an edit that mutated an entity in place (same id, new field values) was silently ignored and the consumer kept rendering stale data until a full reload. The comparison now also walks `dataMap` and falls back to a JSON content compare, matching the existing behavior of `useMutuals`.

## 6.0.0

### Patch Changes

- Updated dependencies [04f6713]
  - @monorise/base@4.2.0

## 5.0.1

### Patch Changes

- a582fe6: Fix `editEntity` and `adjustEntity` so they re-bucket an entity across already-loaded tag slices instead of only patching its data in place. Previously, changing a field that a tag's `processor` derives its `group`/`sortValue` from (e.g. an anomaly's `status`) left the entity sitting in its old tag group with stale membership — so `useTaggedEntities` kept showing, say, a `resolved` item in the `open` list until the backend tag processor caught up and a refetch ran. Both actions now run each tag's `processor` against the updated data and, per loaded slice, keep/add the entity where it now matches and remove it where it no longer does (mirroring the add-only matcher already used by `createEntity`, extended with delete-on-mismatch). Query-filtered slices, which can't be evaluated client-side, still only patch an existing member in place.

  Additionally, `useTaggedEntities` now orders the loaded slice the same way the backend does — descending by the tag sort key `${sortValue}#${entityType}#${entityId}` (rebuilt client-side from the tag's `processor`, matching `ScanIndexForward:false`). Previously it returned entities in raw insertion order, so an optimistically added/updated entity appended to the end regardless of its `sortValue`. This re-orders only the loaded window; on a paginated list an item whose new `sortValue` belongs on an unfetched page may sit at the boundary until the next fetch (a per-user, self-healing approximation).

## 5.0.0

### Patch Changes

- Updated dependencies [9d175ef]
  - @monorise/base@4.1.0

## 4.0.0

### Minor Changes

- b5a1fea: Add adjustEntity for atomic numeric updates on entity fields. Uses DynamoDB's native arithmetic expressions (SET field = field + delta) for race-condition-free concurrent writes. Useful for counters, accumulators, and real-time metrics.

### Patch Changes

- Updated dependencies [b5a1fea]
  - @monorise/base@3.1.0

## 3.0.6

### Patch Changes

- ca13559: Add limit param support to useEntities, with useState for stable tracking. Default params to { limit: 20 }. listMore respects the same limit. Add limit to CommonOptions for useMutuals and listMoreEntities.

## 3.0.5

### Patch Changes

- eb14403: Add limit support to CommonOptions, listMoreEntities, and useEntities listMore for consistent pagination

## 3.0.4

### Patch Changes

- 7a29b6a: Auto-populate mutual store on createEntity so useMutuals reflects new entities without refresh
- 7a29b6a: Fix forceFetch option being ignored in useMutuals and useEntities hooks.

  - `useMutuals`: The useEffect guard `!isFirstFetched` prevented refetching even when `forceFetch: true` was passed. Now checks `!isFirstFetched || opts?.forceFetch`.
  - `useMutuals`: Added `refetch()` method to match useEntity, useEntities, and useTaggedEntities.
  - `useEntities`: Same `!isFirstFetched` guard fix — now honors `forceFetch` option.

- 7a29b6a: Auto-propagate entity state to mutual and tag stores on create, edit, and delete
- Updated dependencies [7a29b6a]
  - @monorise/base@3.0.2

## 3.0.4-dev.3

### Patch Changes

- Updated dependencies [5d4b618]
  - @monorise/base@3.0.2-dev.0

## 3.0.4-dev.2

### Patch Changes

- d3568d3: Fix forceFetch option being ignored in useMutuals and useEntities hooks.

  - `useMutuals`: The useEffect guard `!isFirstFetched` prevented refetching even when `forceFetch: true` was passed. Now checks `!isFirstFetched || opts?.forceFetch`.
  - `useMutuals`: Added `refetch()` method to match useEntity, useEntities, and useTaggedEntities.
  - `useEntities`: Same `!isFirstFetched` guard fix — now honors `forceFetch` option.

## 3.0.4-dev.1

### Patch Changes

- 6602dc2: Auto-populate mutual store on createEntity so useMutuals reflects new entities without refresh

## 3.0.4-dev.0

### Patch Changes

- 9ce08cc: Auto-propagate entity state to mutual and tag stores on create, edit, and delete

## 3.0.3

### Patch Changes

- 5e8d320: Unified monorise package
- Updated dependencies [5e8d320]
  - @monorise/base@3.0.1

## 3.0.2

### Patch Changes

- 0ba4c23: Fix state modification for useTaggedEntities hook

## 3.0.1

### Patch Changes

- 1b8d5ce: Insert if condition to check mutual exists before updating the state

## 3.0.0

### Major Changes

- 70c31c7: Bump to v3

### Patch Changes

- Updated dependencies [70c31c7]
  - @monorise/base@3.0.0

## 2.0.0

### Major Changes

- Bump version

### Patch Changes

- Updated dependencies
  - @monorise/base@2.0.0

## 1.0.0

### Major Changes

- Release v3.0.0 - Major stable release

### Patch Changes

- 586405c: chore: backward compatible react 18
- 9016b15: update react to 19
- e14f480: sync main branch fixes
  - #120
  - #121
  - #127
  - #138
  - #144
  - #148
- Updated dependencies
- Updated dependencies [54beb03]
  - @monorise/base@1.0.0

## 1.0.0-dev.2

### Patch Changes

- 586405c: chore: backward compatible react 18
- e14f480: sync main branch fixes
  - #120
  - #121
  - #127
  - #138
  - #144
  - #148

## 1.0.0-dev.1

### Patch Changes

- 9016b15: update react to 19

## 1.0.0-dev.0

### Patch Changes

- Updated dependencies [54beb03]
  - @monorise/base@1.0.0-dev.0

## 0.4.3

### Patch Changes

- c7f5ec0: add useEntities attributes
  - enable custom search interval
  - added `refetch()` & `listMore()` attributes

## 0.4.2

### Patch Changes

- 2211e49: - fix undefined tag state `dataMap`
  - added update local tag state action
  - added delete local tag state action

## 0.4.1

### Patch Changes

- 5eafbba: feat: support limit mutuals returned

## 0.4.0

### Minor Changes

- 5990059: update:

  - fix: return typing in getEntity()
  - bump minor to prevent breaking changes
    - core.action.getEntity()
    - core.action.getMutual()
    - core.action.getEntityByUniqueField()
    - core.action.createEntity()
    - core.action.upsertEntity()
    - core.action.editEntity()

## 0.3.3

### Patch Changes

- 7df6b1b: chore: standardized error handling when promise call
- Updated dependencies [1fd91c6]
  - @monorise/base@0.0.5

## 0.3.2

### Patch Changes

- a465c32: Fix getMutual action to return instead of throwing error

## 0.3.1

### Patch Changes

- 2eea718: fix: getEntity return type not inferred

## 0.3.0

### Minor Changes

- 63fd472: - breaking change:
  - chore: `useIsUnauthorized` return { isUnauthorized, isLoading }

## 0.2.3

### Patch Changes

- 19efdf5: Update:

  - createEntity accepting custom `requestKey`
    - in some cases, we need to perform bulk create, where multiple requests are deduped
  - expose `getEntity` from core.action

## 0.2.2

### Patch Changes

- 087ae9d: code refactor:

  - refactor lastKey in core/data to receive and return as string, so users no need to wrap fromLastKeyQuery or toLastKeyResponse again
  - delete local mutual entities in deleteEntity function
  - add & expose helper function of getting requestKey, so users no need check back source code for create/edit/delete entity/mutual functions
  - added StandardErrorCode enum to organize all StandardError.code in framework

## 0.2.1

### Patch Changes

- 7fc2cf9: Update

  - chore: add `npm run dev` to ease development locally
  - feat: support more list tag query params
  - fix: potential undefined state
  - fix: unhandled message in processor/create-entity

## 0.2.0

### Minor Changes

- d9c74bf: Introduce useEntityByUniqueField hook

### Patch Changes

- Updated dependencies [47957b2]
  - @monorise/base@0.0.4

## 0.1.2

### Patch Changes

- f0c7994: fix file delete endpoint

## 0.1.1

### Patch Changes

- 6867c27: fix axios interceptor removing all headers

## 0.1.0

### Minor Changes

- ea9d13f: file upload service disable loading and pass filetype

## 0.0.6

### Patch Changes

- Updated dependencies [06e2048]
  - @monorise/base@0.0.3

## 0.0.5

### Patch Changes

- 59d3bcb: fix mutual state key

## 0.0.4

### Patch Changes

- 9c122b7: feat(react): add onProgress to uploadFile
- 6f5ce33: - expose `TagRepository` type
  - `listEntitiesByEntity`: added `'#'` at the end of `SK` value to prevent accidentally got unwanted entity (eg.: desire to get `company` entity but returned both `company` & `company-staff` entities)
  - `editEntity`: update local mutual state to latest entity data
  - `useEntities`: expose `lastKey` & `isFirstFetched` attribute
  - `useMutuals`: expose `lastKey` attribute and added `listMore` function

## 0.0.3

### Patch Changes

- d8bbd51: bump without changes

## 0.0.2

### Patch Changes

- 83579b5: update monorise/base as peer dependency
- 83579b5: expose attributes and add options to useEntity & useMutuals hook
- c79f845: bump react
- 83579b5: fix: clashed statekey when useMutuals with chainEntityQuery
- 83579b5: Amend editMutual method to use PATCH method
- 83579b5: add createLocalMutual action
- 83579b5: added useTaggedEntities hook
- 83579b5: fix axios request config typing
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
- Updated dependencies [83579b5]
  - @monorise/base@0.0.2

## 0.0.2

### Patch Changes

- 3517300: fix: clashed statekey when useMutuals with chainEntityQuery

## 0.0.1

### Patch Changes

- d228c47: setup changesets
- Updated dependencies [d228c47]
  - @monorise/base@0.0.1

## 0.0.1-dev.0

### Patch Changes

- d228c47: setup changesets
- Updated dependencies [d228c47]
  - @monorise/base@0.0.1-dev.0
