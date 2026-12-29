# What's new in v2

Monorise v2 writes less, checks more, and needs less code from you. It's also built so that coding agents can develop and test in parallel, each on its own stage.

::: info Pre-release
v2 is published under the `dev` tag. `npm install monorise` still installs v1.

```bash
npm install monorise@dev
```

`npx monorise@dev init` scaffolds a v2 project, but installs the `monorise` package without a tag. Run `npm install monorise@dev` in the new project before you start it.
:::

| | v1 | v2 |
|---|---|---|
| **Index writes when an entity with 10 relationships changes**¹ | 23 | 0 |
| **API key access** | Every key can do everything | [Policies](/api-keys) per entity type, field, relationship and custom route |
| **An entity's config** | Two schemas to keep in step | [One list of fields](/concepts/entities#defining-an-entity), with rules that hold for every write |
| **Per-user checks** | Written by hand in your proxy | [Rules](/proxy#rules), refused unless allowed |
| **Proxy route** | Two files that forward everything | One file, [`createProxyHandler`](/proxy) |
| **WebSocket connections** | The client names itself | A [ticket](/websocket#connecting) from your server says what it may see |
| **Queue polling on an idle stage** | Always on, billed by SQS | None, with [`eventDelivery: 'direct'`](/sst#event-delivery) |
| **Looking at your data** | Your own scripts or the AWS console | [`npx monorise devtool`](/devtool) |

¹ Counted from the code, for an entity with a list row, one unique value, one tag and 10 relationships. The 13 copies themselves are still written.

## Fewer writes

Monorise keeps copies of an entity wherever it's read: in lists, under tags, and beside each related entity. v2 keeps the same copies with less work.

- **Refreshing a copy no longer writes an index.** The replication indexes hold only keys, so a change to an entity's data doesn't touch them.
- **Quick edits are merged.** Five edits in a row to an entity with 100 copies used to cost 500 copy writes. When the edits arrive in one batch, they now cost 100.
- **Unchanged relationships are left alone.** Adding one relationship to an entity with 100 used to write all 101. It now writes the new one, when only one side has a field for the relationship.
- **Processors run only when there's work.** Entity types without tags skip the tag processor, and the replication processor no longer wakes up for its own writes.

Each function also bundles only the code it runs, so functions start faster.

### Measured

These compare v2 builds before and after each change, on a real AWS stage running the same end-to-end tests:

| | Before | After |
|---|---|---|
| Entity index write units per API request | 1.99 | 0.94 |
| Table and index write units per API request | 6.03 | 4.99 |
| Cold start, processors | about 570 ms | 418 ms |
| Cold start, API | 542 ms | 471 ms |

The first two rows cover only the move to keys-only indexes. That change has a price: read units rose 7%, and the slowest 1% of replication runs went from 370 to 522 ms. Your own numbers depend on how many copies your entities have.

For the time each kind of read and write takes, see [How long requests take](/architecture#how-long-requests-take).

## One config, checked on every write

`defineEntity` replaces `createEntityConfig`. You list each field once, and Monorise derives the rest: what a create needs, what an update takes, the types and the forms' validators.

- **[Rules](/concepts/entities#rules) across fields.** "The end date is after the start date" now holds for updates too, even when the request sends only one of the dates, or two requests arrive at once.
- **[`serverOnly` and `immutable`](/concepts/entities#who-can-write-a-field) fields.** Say in the config which fields clients can't set or change.
- **Misspelt fields are refused** instead of dropped without a word.
- **[Mutuals](/concepts/mutuals#mutuals-with-data) defined once.** Send a mutual's data with its ID: `{ id: 'u1', data: { role: 'editor' } }`.
- **Older records get defaults on read**, so adding a field needs no backfill.

See [Upgrading entity configs](/upgrade-entity-configs), which a command does most of.

## More secure

- **Scoped API keys.** Give each app, service or agent a key that reaches only what it needs. Fields a key can't read are left out of its responses. See [API Keys](/api-keys).
- **Rules for each user.** The proxy describes every request as operations and checks each against your rules, including every entry in a transaction. An operation without a rule is refused. See [Proxy](/proxy#rules).
- **WebSocket access by ticket.** A connection sees only what its ticket grants, a ticket can hide fields, and you can [close a user's connections](/websocket#closing-a-subscriber-s-connections).
- **Changes traced to a key.** Events from an API request carry the policy and fingerprint of the key that made it. See [Tracing changes](/api-keys#tracing-changes-to-a-key).
- **Quieter logs.** Core's error logs show a record's field names and IDs, not its values, with the exceptions listed in [Debug logging](/deploying#debug-logging).

## More flexible

- **Conditions that take values.** The client sends a condition's name and arguments, and your config decides what they mean. See [Conditions that take args](/concepts/entities#conditions-that-take-args).
- **The latest write, when you need it.** Add `?latest=true` to a read by ID, by unique field or of a relationship.
- **Each stage pays for what it uses.** Choose [direct event delivery](/sst#event-delivery) and turn off [alarms](/sst#constructor) on stages nobody watches.
- **Any server framework.** `createProxyHandler` takes a standard `Request`, so it works with [Next.js, React Router, Hono](/proxy#other-frameworks) and others.
- **Your own auth.** Monorise no longer handles sign-in or user identity, so any auth library fits.

## Less boilerplate

- **One proxy file** replaces hand-written forwarding, session checks and per-user checks.
- **A local dashboard.** `npx monorise devtool` lists, searches and edits your data on any stage, with nothing to deploy.
- **Live lists that catch up by themselves.** [`useEntityFeed`](/websocket#entity-feed) reconnects and refills the lists it follows.
- **Errors you can branch on.** Every error from Core is JSON with a `code`, and React's `RequestError` carries its `status`, `code`, `details` and `data`. A taken unique value names its field in `details`.
- **Configs grouped your way.** Put entity configs in [subdirectories](/getting-started#entity-config-directory), such as `payment/order.ts`.

## Agentic-first

Everything above also helps a coding agent. One config file per entity means less code to write and review. A build that checks configs and policies catches mistakes before a deploy. Named errors tell the agent what to fix.

Most of all, an agent can deploy its own copy of your whole backend, test against real AWS, and remove it, while other agents do the same. See [Building with agents](/building-with-agents) for the workflow we recommend.

## Upgrading from v1

Try the upgrade on a separate stage first, then deploy to production **while the app is quiet**.

### 1. Update the packages

- Update SST to 4.17.1 or later, and `hono` to 4.13.26 or later if your app pins it.
- Update every Monorise package together. The combined `monorise` package does this for you.
- Move to Zod 4, and convert your entity configs: [Upgrading entity configs](/upgrade-entity-configs).
- Run `npx monorise build`. Move anything in `configDir` that isn't an entity config, such as shared schemas in a subdirectory. The build now fails on it.

### 2. Update your code

| Change | What to do |
|---|---|
| `account-id` is gone, along with `accountId` in services and hooks, and `createdByAccountId`, `updatedByAccountId` and `deletedByAccountId` in events | Record the user in your own data |
| React's auth module is gone: `useProfile`, `requestLogin`, `logout` and others | Use your auth library |
| A taken unique value answers `409`, not `400` | Check for the code `UNIQUE_VALUE_EXISTS` |
| A hook's `error.code` is the server's code, not the HTTP status text | Compare with codes such as `UNIQUE_VALUE_EXISTS`, and read the response body from `error.data` |
| WebSocket connections need a ticket | Add a [ticket route](/websocket#ticket-proxy-route), and pass `getTicket` to the shared socket |
| Deleting a relationship sends `mutual-deleted`, not `mutual-updated` | Subscribe to `mutual-deleted` too |
| An adjustment must fit the schema, including `.min()` and `.max()` | Declare adjusted fields as `z.number()` |
| New entity IDs can't contain `/`, `\`, `?`, `#`, `%` or control characters | Encode IDs you build from URLs or paths |
| Analytics can read only its own Glue database | Name any others in `analytics.readableGlueDatabases` |

Moving to `createProxyHandler` is optional. See [Moving from `proxy-request.ts`](/proxy#moving-from-proxy-request-ts).

### 3. Deploy

The first deploy keeps your table and its data, but replaces the replication indexes, queues, functions and event bus.

1. **Empty the dead-letter queues.** Messages left in the old queues are deleted with them.
2. **Pause writes if you can.** Until the new indexes are built, changes aren't copied to lists, tags and relationships. That takes minutes, or longer on a large table.
3. **Deploy**, then check the dead-letter queues again. A copy that missed a change is corrected the next time its entity changes. Delete leftover copies of a removed entity by hand.

::: danger Don't roll back Core
v1 can't find some of the rows v2 writes. After a rollback, lists and unique values go stale, and a deleted entity can stay listed.
:::

Rules you added to the event bus outside your SST config aren't recreated. See [Resource names](/sst#resource-names) for what's renamed and what's replaced.
