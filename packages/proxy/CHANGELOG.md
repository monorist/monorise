# @monorise/proxy

## 4.0.0-dev.9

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

## 3.2.0-dev.8

### Minor Changes

- e2b0677: Pages can now render on the server with their data, in any React framework. `createServerReader`, from the new `monorise/react/server` entry, reads entities, lists and relationships in a loader or server component by calling your own proxy, so the same sign-in and rules apply as in the browser. Pass its `serverData()` to `ServerDataProvider`, and `useEntity`, `useEntityByUniqueField`, `useEntities`, `useMutual`, `useMutuals` and `useTaggedEntities` render with it in the server's HTML and don't fetch it again in the browser. One visitor's data never enters the store the server shares between requests.

  `timeoutMs` limits how long each server read may hold up the page. For this, a proxy now exposes its `basePath`, and stops a read from Core when the request for it is given up. Code that builds its own object of the type `ProxyHandler`, rather than taking it from `createProxyHandler`, needs to add `basePath`.

## 3.2.0-dev.7

### Patch Changes

- a80c712: A transaction's errors say which operation they refuse.

  - **`operationIndex`.** When Core refuses one operation of `POST /transaction`, such as for an invalid condition, ID, payload or adjustment, or a unique value that's taken, the answer names it, counted from 0. In-process callers find it on the error. If several are refused, it names one of them.
  - **An operation that isn't an object,** such as `null`, answers `400 TRANSACTION_INVALID_OPERATION`. It answered 500.
  - **Analytics models.** A model whose `schedule` isn't `rate(...)`, `cron(...)` or `at(...)`, which is all AWS takes, now fails before anything is deployed, with an error that names the model.
  - **Devtool.** It reads fields through Zod 4 wrappers such as `lazy`.
  - **Proxy.** The examples in its doc comments use neutral names.

## 3.2.0-dev.6

### Minor Changes

- 44b80fa: A WebSocket ticket can name an API key policy, and its connection receives only what that policy can read.

  Live updates carry every field of a record, even those a policy hides over HTTP. Pass `policy` to `generateWebSocketTicket` to leave out the fields, entity types and relationships the policy can't read. Without `feedTypes`, such a feed also follows only the types it can read. `generateWebSocketTicket` throws if Core doesn't apply the policy, so deploy this version of Core before you pass one. Tickets without a `policy` work as before.

### Patch Changes

- ccd2e10: Chain queries and transactions do no more reads than they need.

  - **Chain queries** read each entity of a hop once, however many paths lead to it. A chain that went back and forth between two types multiplied its reads at every hop. The result no longer repeats a relationship found by several paths. For an entity linked to several parents in a chain, `monorise/react` keeps one of those links, as before, but it may now be another one. A `chainEntityQuery` of more than 10 types answers 400.
  - **Transactions** of more than 100 operations, which DynamoDB can't commit, are refused before anything is read.
  - **`createProxyHandler`** refuses both with `400 BAD_REQUEST` before it runs any rule.

- 5a16ed7: The proxy refuses writes another site could make with a visitor's cookies, and paths a deployed Core would read differently from its rules.

  - **Cross-site writes.** `createProxyHandler` answers `403 CROSS_SITE_REQUEST` to a `POST` to Core's own routes from another origin, unless it's sent as `application/json`. A browser sends JSON, and any `PUT`, `PATCH` or `DELETE`, only after a CORS preflight, so those are still taken. An app on another origin that sends a `POST` with no body, such as linking two entities with no data, must send `{}` as JSON instead. Servers, the same origin and custom routes (`/app/*`) are unaffected.
  - **Ticket requests.** `generateWebSocketTicket` encodes `entityType` and `entityId`, so an ID can't change which Core route is called. It and `closeWebSocketConnections` throw on an ID that would, or on an empty one.
  - **Paths.** API Gateway decodes a path before Core reads it, so some encoded IDs reached Core as another ID or route than the rules had checked. `createProxyHandler` now answers 400 to a path segment, a custom route's included, that contains `/`, `\`, `?`, `#`, a control character or `%` with two hex digits, ends in a space, or is `.` or `..`. It refuses the same in an operation's `entityId` or `byEntityId` when the ID comes from the body, since a rule may look it up by path.

- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 3.2.0-dev.5

### Patch Changes

- 14d6af8: Proxy rules now see every write a request makes, as Core will make it. A rules table may need a rule for an operation it wasn't asked about before; outside production, the proxy logs the rule to add.

  - **Relationship fields with `toMutualIds`,** and values that aren't a list of IDs, are a relationship `create` without an `entityId`, since only Core knows the IDs. Before, no relationship `create` was described.
  - **Relationship fields of an `asEntity` entity,** sent in the relationship's `mutualData`, are relationship `create`s too. A relationship field also uses its own `asEntity`, not that of another field to the same type.
  - **IDs that aren't strings.** A transaction entry, or a `POST /entity/:type` body, with an `entityId` such as `["o1"]` is refused with 400. Before, its operation had no `entityId`. An update, adjust, delete or relationship entry without one is refused too.
  - **Query parameters** are forwarded as the rules read them, so a percent-encoded name can't make Core read another value. A custom route's query string is still forwarded as sent.
  - **`$where`** on an update is the operation's `where`, so a rule can refuse it.

## 3.2.0-dev.4

### Minor Changes

- 2f660e4: Relationship reads can read the latest write, as entity gets can.

  - `GET /mutual/:by/:byId/:type/:id?latest=true` and `GET /mutual/:by/:byId/:type?latest=true` read strongly consistently, at twice the read capacity. A chain query with `?latest=true` reads every hop so. Use it for a check made right after a link was created, or a route that writes per-link values back from a list.
  - `MutualRepository.listEntitiesByEntity` takes `consistentRead`, as `getMutual` already did.
  - The mutual processor now lists a record's current links strongly consistently. It writes each kept link back with what the `mutualDataProcessor` makes of its stored copy, and an eventually consistent list could return a copy from before a direct `PATCH /mutual` made just before the field update, undoing it. This doubles that one query's read cost.
  - The proxy marks such a relationship `read` with `latest: true`, so a rule can see or limit it.

- 18f1bc5: A lookup by unique field can read the latest write. `GET /entity/:type/unique/:field/:value` reads the unique value's row, whose copy of the entity replication updates after each write, so a lookup right after an update returned the old data. With `?latest=true` it reads the row strongly consistently, then the entity the row points to, also strongly consistently: about four times the read capacity of a plain lookup. `EntityRepository.getEntityByUniqueField` takes `consistentRead` for the same. If the entity no longer holds the value (it moved between the two reads), the lookup answers 404. The proxy marks such a get with `latest: true`.

## 3.2.0-dev.3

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

- 4b13348: An entity listing's operation has `start` and `end` only when Core reads them: both non-empty, and no search (`query`). Core ignores a lone `start` or `end` and lists as if neither were sent, and a search reads every match, but the proxy still described the range. A rule that checked `start` could be passed with a lone `start` (`?start=2026-01`), or with a search, and Core then returned what the rule meant to keep out. Tag listings are unchanged: Core reads either end alone there.

## 3.2.0-dev.2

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

- 142ed6b: Proxy rules see the whole page a listing reads. They can now cap `limit` and check a tag listing's `query`.

  - A tag listing carries its `query`, `limit` and `lastKey`. An entity listing and a relationship listing carry `limit` and `lastKey`.
  - `limit` is the number Core reads. A value that isn't a number comes through as `NaN`.
  - Without a `limit`, Core returns every match. A `limit` of `0` caps nothing, so it's absent too. A search (`query` on `GET /entity/:type`) and a chain query are read in full, so they carry no `limit` or `lastKey`. A search's `query` is trimmed, as Core trims it: a blank one isn't a search to Core, so it's absent and the listing carries its page. A tag listing's `query` is left out when it sends `start` or `end`, since Core then ignores it.
  - Rules can't decode `lastKey`, and don't need to: DynamoDB refuses a `lastKey` from another tag, group, range, `byEntityId` or entity type. New Core tests check this against LocalStack.

## 3.2.0-dev.1

### Patch Changes

- ad110bf: `createProxyHandler` fixes from early use:

  - Every response carries `cache-control: private, no-store` unless Core set its own, so a CDN never serves one user's response, or a cached error, to the next user of the same URL.
  - A throw from `authenticate`, `caller` or a rule answers 500 `PROXY_ERROR` naming what threw, and logs the error, instead of escaping `handle()`.
  - An `update` or `adjust` that names a condition carries it as `condition`, from `$condition` or a transaction entry's `condition`, so a rule can require one.
  - `@monorise/proxy` declares its repository, which npm's provenance check needs: `3.2.0-dev.0` failed to publish without it.

## 3.2.0-dev.0

### Minor Changes

- 573d047: Add `createProxyHandler` to `monorise/proxy`: your app's server route in front of Monorise Core, in one file.

  - **Per-user rules:** each request is described as operations (entity get, list, create, update, adjust and delete; relationship read and writes, including relationship fields, the entities `asEntity` creates and every transaction entry; custom routes) and checked against rules before it reaches Core. An adjust is its own action, so a rule written for update values never approves one. Rules are strict by default, with `'*'` fallbacks and `allow`/`deny` helpers; `rules: { '*': allow }` lets the key alone decide.
  - **Several kinds of caller:** `authenticate` reads the session, `caller` picks an entry in `callers`, and each entry has its own API key, rules and custom-route rules.
  - **Safe forwarding:** only `content-type`, `accept`, `accept-language` and `x-request-id` are forwarded, with the caller's `x-api-key`; cookies, `authorization` and client-sent keys never reach Core. Core's response passes through unchanged.
  - **Any framework:** `handle(request)` takes a web-standard `Request`, with `GET` to `DELETE` aliases for Next.js. `checkRequest(request)` runs every step but forwarding, for testing rules.
  - **Typed:** rule tables, operations and payloads are typed from the generated `Entity`, `EntitySchemaMap` and `mutualData` names.

  `monorise init` now generates `app/api/core/[...path]/route.ts` with `createProxyHandler`, plus a WebSocket ticket route, instead of `proxy-request.ts` and `[...proxy]/route.ts`. Existing projects keep their files; see the [Proxy](https://monorise.dev/proxy) guide to move.

## 3.1.0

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
