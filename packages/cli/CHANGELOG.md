# @monorise/cli

## 5.0.0-dev.14

### Patch Changes

- b7bbae4: The v2 codemod keeps a mutual field's `.length()` when a `.min()` or `.max()` comes with it: `.length(3).max(5)` becomes `{ min: 3, max: 3 }`, not `{ min: 3, max: 5 }`.

## 5.0.0-dev.13

### Patch Changes

- 03e17f1: `mutual()` takes a `max`: the most mutuals the field takes, checked on create, update, upsert and in transactions, as `min` is. It can't be set with `one`. A `min` above `max`, or a `min` or `max` that is negative or not a whole number, now throws when the config loads. Such a `min` was accepted before.

  The v2 codemod turns `.max()`, `.length()` and `.nonempty()` on a mutual field's list into `min` and `max`. It also marks the checks a mutual field can't have, such as a pattern for its IDs, and limits that differed between a create and an update, where it keeps the stricter one. It used to drop some of these without saying so.

- 083971d: - **Replication retries conflicting updates at once.** When a transaction was writing a copy that the replication processor had to update, the whole stream record failed and waited for Lambda to retry it. The update is now tried again, up to twice, before the record fails.
  - **Its error says what failed.** `REPLICATION_ERROR` is logged with the DynamoDB error behind it.
  - **The codemod's import alias.** In a file with its own `mutual`, the helper is imported as `mutualOf`, not `mutualField`, which is also the name of a tree's setting.

## 5.0.0-dev.12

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

## 4.6.0-dev.11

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

## 4.6.0-dev.10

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

## 4.6.0-dev.9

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

- ac36190: Safer defaults around dependencies, analytics permissions and new projects.

  - **Dependencies.** `hono` 4.13.26, `nanoid` 5.1.16 and `axios` 1.22.0 are now the lowest versions accepted, for their security fixes. `hono` is a peer dependency: if your app pins an older 4.x, update it.
  - **Analytics permissions.** The analytics functions may use only their own Athena workgroup and Glue database, instead of every one in the account. **If a query, view or model reads another Glue database**, name it in `analytics.readableGlueDatabases` before you deploy, or it fails with `AccessDenied`.
  - **Open proxy warning.** In production, `createProxyHandler` logs a warning when it has no `authenticate` and its rules are `{ '*': allow }`, as in a generated project. It still forwards.
  - **New projects.** `monorise init` ends by naming the two generated routes that need your sign-in before real users arrive.

## 4.6.0-dev.8

### Patch Changes

- 00b9e3a: The devtool now answers only its own page and local programs. A request from another website, from another local app's page, or under a hostname other than `127.0.0.1` or `localhost` gets 403, so a site open in the same browser can't use the stage the devtool is connected to. A malformed URL gets 400 instead of stopping the devtool.

## 4.6.0-dev.7

### Patch Changes

- 95f53fc: `monorise dev` now picks up config edits without a restart. It loaded configs with `import()`, and Node caches an ES module for the life of the process, so after an edit the watcher regenerated from each config as it was at startup. Generated files and the relationship checks didn't change until `monorise dev` was restarted. Each generation now loads `monorise.config.ts`, the entity configs, and everything they import in a fresh tsx namespace, which it unregisters afterwards.

  The watcher also watches the project files the configs import from outside the config directory, such as shared mutual configs and `monorise.config.ts`, so editing one regenerates too.

## 4.6.0-dev.6

### Minor Changes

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

### Patch Changes

- 6254a8b: `monorise build` and `monorise dev` now run the mutual config checks. The shipped CLI had its own copy of the config generator without them. The checks existed only in a second copy the CLI didn't use. There is now one generator.

  A build fails when two different mutual configs are wired for the same entity pair, when a mutual's declared `entities` don't match how it's wired, or when a hand-built mutual config sets `asEntity` with a missing or independent `mutualDataSchema`.

  **A project with conflicting mutual configs for one pair now fails to build.** Before, the build passed. Use the same `createMutualConfig` instance on both sides.

  The generated files are otherwise unchanged.

- 5b782d6: WebSocket connections need a ticket, and see only what it grants.

  **Behaviour change:** `$connect` no longer accepts `?token=` or an `Authorization` header. Both took the value as the caller's ID without checking it, and the connection could then subscribe to any entity type, any relationship list or any ephemeral channel. Connect with a ticket instead. For local development, `webSocket: { enabled: true, allowUnverifiedTokens: true }` on `MonoriseCore` accepts tokens again.

  - **Tickets name a subscriber and grants.** `POST /ws/ticket/:entityType/:entityId` (and `generateWebSocketTicket`) take `subscriberId`, who the connection belongs to (defaults to `entityId`), and `grants`: `entityTypes`, `mutuals` and `channels` (a trailing `*` grants a prefix). A ticket-scoped connection follows its feed, and may subscribe to, or send on, only what its ticket grants. Anything else gets an `error` message with code `NOT_ALLOWED`. An ephemeral message's `senderId` is the subscriber.
  - **Close a subscriber's connections:** `DELETE /ws/subscriber/:subscriberId/connections` (`full` keys), `closeWebSocketConnections` in `@monorise/proxy`, or `container.websocketService.closeSubscriberConnections`. It removes the connections' records, closes them through API Gateway, and retires tickets issued to the subscriber before the call.
  - **Broadcast only some entity types:** `webSocket.entityTypes` on `MonoriseCore` filters the broadcast Lambda's table-stream event source to those types, so writes to other types never invoke it. A relationship is broadcast when both its types are listed.
  - **Cheaper feed fan-out:** a feed notes which entity types it follows. A change no live feed follows skips the fan-out, and otherwise only the changed entity's relationships with feed entity types are read, instead of every relationship it has with one query each.
  - **React:** `initializeWebSocketManager(WebSocketManager, url, { getTicket })` connects the shared socket behind `useEntitySocket`, `useMutualSocket` and `useEphemeralSocket` with a fresh ticket on every connect and reconnect.
  - **`monorise init`** generates a ticket route that passes `subscriberId`.

  Feeds of connections opened before the upgrade resume once they reconnect with a new ticket.

## 4.6.0-dev.5

### Patch Changes

- 2412f02: Restore the devtool schema reference's original field-name styling while
  keeping fields clickable, improve suggested values for common person and
  organisation fields, and clarify that manual connections accept any API key.

## 4.6.0-dev.4

### Minor Changes

- 0123161: Make entity and mutual schema field names clickable so missing fields can be
  added to the JSON editor with suggested values, and add an ISO timestamp
  shortcut for timestamp fields.

## 4.6.0-dev.3

### Minor Changes

- 845864c: Allow a devtool user to connect to a Monorise Core URL with a manually shared
  API key from the dashboard. The key is cleared from the password field after
  submission, retained only by the local Node process, and represented in the
  browser by a fingerprint.

## 4.6.0-dev.2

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

## 4.6.0-dev.1

### Patch Changes

- 638323c: `monorise init` points the `#/monorise` alias at `.monorise/config.ts` instead of `.monorise/index.ts`. With Vite 8 (Rolldown), importing `index.ts` named a shared client chunk `.monorise-<hash>.js`, which static servers that skip dot-files answered with 404. Existing projects can make the same one-line change; see the FAQ.

## 4.6.0-dev.0

### Minor Changes

- The dev pre-releases now include everything released from main up to base 4.8.0 and core 4.11.0: indexed search, warnings instead of failures for removed analytics fields, mutual traces behind `MONORISE_DEBUG`, and the CloudWatch dashboard off by default. API key search checks now cover an entity's indexed `search` fields, not only `searchableFields`. Base, cli and sst stay a minor above main's releases, since dev adds API key policies, the proxy template and the `default` policy placeholder on top of them.

## 4.5.0-dev.1

### Minor Changes

- 2b0c3aa: Add the built-in `default` API key policy: keys you can narrow later without changing them. Keys under `default` in `API_KEYS` can do everything `full` can until the project defines a policy named `default`; from then on they get exactly what it grants. The SST placeholder for `API_KEYS` is now `{"default": ["secret1", "secret2"]}`, and `monorise init` scaffolds `monorise/api-keys.ts` and points `apiKeys` at it. The array form still gives every key `full`, unchanged.

## 4.5.0-dev.0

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

## 4.5.0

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

## 4.4.0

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

## 4.3.0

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

## 4.2.0

### Minor Changes

- 837c455: Add opt-in Athena analytics with schema-generated entity and mutual datasets, durable history, daily current-state materialization, point-in-time backfill, named query API, deployment-managed views, and scheduled Iceberg models.

## 4.1.2

### Patch Changes

- 90a45e2: Generate an application-owned `X_API_KEY` secret for backend proxies instead of embedding the selected Core API key in the Next.js environment.

## 4.1.1

### Patch Changes

- 90e7486: Release CLI custom route generation fixes in the unified package.

## 4.1.0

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

## 4.0.0

### Major Changes

- e6a935f: Upgrade to SST v4

  - Bumped `sst` peer dependency from `^3.16.3` to `4.7.3`
  - Fixed internal type leak in `QFunction` that referenced `.sst/platform` paths
  - Updated `examples/basic` to use SST v4 and the unified `monorise` package
  - Added migration guide at `docs/MIGRATE-SST-V4.md`

## 3.0.3

### Patch Changes

- b59075f: Fix combined package DTS rewriting and CLI monorepo detection

  - build.js: Fix regex that missed rewriting some `@monorise/*` imports in `.d.ts` files (global regex `lastIndex` bug + missing double-quote patterns)
  - cli: Add `detectCombinedPackage()` that walks up directory tree for monorepo hoisting support, and generate correct module augmentation based on detection

## 3.0.3-dev.0

### Patch Changes

- b59075f: Fix combined package DTS rewriting and CLI monorepo detection

  - build.js: Fix regex that missed rewriting some `@monorise/*` imports in `.d.ts` files (global regex `lastIndex` bug + missing double-quote patterns)
  - cli: Add `detectCombinedPackage()` that walks up directory tree for monorepo hoisting support, and generate correct module augmentation based on detection

## 3.0.2

### Patch Changes

- 7a29b6a: Add module augmentation for monorise/base combined package to fix type resolution
- 7a29b6a: include handle @

## 3.0.2-dev.1

### Patch Changes

- 37193cc: include handle @

## 3.0.2-dev.0

### Patch Changes

- eeb410d: Add module augmentation for monorise/base combined package to fix type resolution

## 3.0.1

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

- 9c0dcaf: fix: Provide a default typing for EmailAuthEnabledEntities
- a83462f: update:

  - sst: support `configRoot`
  - sst: piggyback fix tsconfig.json indefinite loop when build
  - sst: comment out unused send alarm handler
  - cli: support `--config-root`
  - cli: piggyback fix tsconfig.json indefinite loop when build

- b642115: fix: monorise.config.ts read path inconsistency
  chore: help manual update to --config-root
- c3609ab: feat: dependency container access from custom route

## 1.0.0-dev.3

### Patch Changes

- 9c0dcaf: fix: Provide a default typing for EmailAuthEnabledEntities

## 1.0.0-dev.2

### Patch Changes

- b642115: fix: monorise.config.ts read path inconsistency
  chore: help manual update to --config-root
- c3609ab: feat: dependency container access from custom route

## 1.0.0-dev.1

### Patch Changes

- a83462f: update:

  - sst: support `configRoot`
  - sst: piggyback fix tsconfig.json indefinite loop when build
  - sst: comment out unused send alarm handler
  - cli: support `--config-root`
  - cli: piggyback fix tsconfig.json indefinite loop when build

## 1.0.0-dev.0

### Major Changes

- 54beb03: monorise to support sst v3

## 0.1.0

### Minor Changes

- c9bbbd9: add cli dev mode

## 0.0.2

### Patch Changes

- 83579b5: Remove export of createEntityConfig
- 83579b5: monorise cli generate an export default config object
- 83579b5: EntitySchemaMap should be using Entity enum as key

## 0.0.2-dev.2

### Patch Changes

- c8c3a45: EntitySchemaMap should be using Entity enum as key

## 0.0.2-dev.1

### Patch Changes

- 9200378: Remove export of createEntityConfig

## 0.0.2-dev.0

### Patch Changes

- 0e87cb0: monorise cli generate an export default config object

## 0.0.1

### Patch Changes

- d228c47: setup changesets

## 0.0.1-dev.0

### Patch Changes

- d228c47: setup changesets
