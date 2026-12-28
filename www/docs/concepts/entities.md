# Entities

An **entity** is a distinct, identifiable object or concept that can have data stored about it. Entities are the primary building blocks of your data model.

## Example

If you're modeling a bookstore, you might define entities such as:

- `book` — represents an item in your inventory
- `author` — represents a person who wrote a book
- `customer` — represents someone who buys books

## Defining an entity

Define each entity with `defineEntity`: its name, then its fields as [Zod](https://zod.dev) 4 validators.

```ts
import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

export default defineEntity('project', {
  displayName: 'Project',
  fields: {
    name: z.string().min(1),
    code: z.string(),
    status: z.enum(['draft', 'published']).default('draft'),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    taskCount: z.number().int().default(0),
  },
  immutable: ['code'],
  serverOnly: ['taskCount'],
  unique: ['code'],
  search: ['name', 'code'],
  relations: {
    teamId: relation('team', { one: true, required: true }),
  },
  rules: {
    endAfterStart: {
      fields: ['startDate', 'endDate'],
      check: ({ startDate, endDate }) =>
        !startDate || !endDate || endDate >= startDate,
      message: 'endDate is before startDate',
    },
  },
});
```

This one config gives you the validation of every write, the TypeScript types, the indexes and the API's rules.

## Configuration fields

The first argument is the entity's name: lower-kebab-case and unique, such as `'user'` or `'learning-activity'`. The second takes:

| Field | Required | Description |
|-------|----------|-------------|
| `fields` | Yes | Every stored field and its validator (see [Fields](#fields)) |
| `displayName` | No | Human-readable name. Defaults to the entity's name |
| `immutable` | No | Fields set on create and not changed after (see [Who can write a field](#who-can-write-a-field)) |
| `serverOnly` | No | Fields only your server writes (see [Who can write a field](#who-can-write-a-field)) |
| `unique` | No | Fields no two entities of the type share a value of (see [Unique fields](#unique-fields)) |
| `search` | No | Fields `?query=` finds entities by (see [Search](#search)) |
| `relations` | No | Fields that link to other entities (see [Mutuals](/concepts/mutuals)) |
| `rules` | No | Checks across fields that hold for every write (see [Rules](#rules)) |
| `tags` | No | Tag access patterns (see [Tags](/concepts/tags)) |
| `ttl` | No | When the entity expires (see [TTL](#ttl-time-to-live)) |
| `updateConditions` | No | Named conditions for [`editEntity`](/react#editentity) |
| `adjustmentConditions` | No | Named conditions for [`adjustEntity`](/react#adjustentity) |
| `subscribes`, `trees` | No | Relationships computed from others (see [Trees](/concepts/trees)) |

`entityId`, `createdAt` and `updatedAt` are kept by Monorise and can't be fields.

## Fields

List each field once, with the validator it must always meet. Its validator says how it's written too:

| Validator | On create | On update |
|---|---|---|
| `z.string()` | Required | May be left out |
| `z.string().optional()` | May be left out | May be left out |
| `z.string().default('x')` | `'x'` when left out | Left as stored when left out |

- **An unknown field is refused** with a 400, on create, update and upsert. A misspelt field is an error instead of a value that silently isn't saved.
- **Older records get defaults on read.** An entity written before you added a field with a `.default()` reads as if it had it. Nothing is written to it, so a condition on that field still sees it as missing.
- **A field must store what it validates.** A validator that changes a value's type, such as `z.string().transform(Number)`, or one that can't be stored as JSON, such as `z.date()`, fails the build. `.trim()` and `.toLowerCase()` are fine. Store dates as ISO strings.

::: tip Adding a required field to a live entity
Stored records without it stay readable, but their type says the field is there. Give a new field a `.default()` or make it `.optional()`.
:::

## Who can write a field

Every field can be written by clients unless you say otherwise.

| | Client | Your server |
|---|---|---|
| A normal field | Create, update, adjust | Create, update, adjust |
| `immutable` | Create only. An update may send the stored value again | Create, update, adjust |
| `serverOnly` | Refused | Create, update, adjust |

A **client** is a request with a [scoped API key](/api-keys). **Your server** is a request with a `full` key, a call to a Core service from a custom route or processor, or a request to a Core that asks for no API key.

A required `serverOnly` field can't be set by a client's create, so give it a `.default()` or make it `.optional()`.

::: warning Behind a proxy with a full key
A [proxy](/proxy) that calls Core with a `full` key writes as your server, so `serverOnly` and `immutable` don't stop what it forwards. Give the proxy a scoped key, or refuse those fields in its rules.
:::

## Rules

A rule is a check across fields that must hold for the entity **as it will be stored**. It covers every write by every caller: creates, updates, upserts, adjustments and transactions, from the API or from your own code.

```ts
rules: {
  // Must always be true of the entity.
  endAfterStart: {
    fields: ['startDate', 'endDate'],
    check: ({ startDate, endDate }) =>
      !startDate || !endDate || endDate >= startDate,
    message: 'endDate is before startDate',
  },
  // About the change itself: the values before and after.
  publishedStays: {
    fields: ['status'],
    on: ['update'],
    change: ({ prev, next }) =>
      prev?.status !== 'published' || next.status === 'published',
    message: "A published project can't go back to draft",
  },
},
```

| Setting | Description |
|---|---|
| `fields` | Every field the rule reads. It's given only these |
| `check` | Takes the fields as they will be stored. Returns whether they're allowed |
| `change` | In place of `check`: takes `{ prev, next }`. `prev` is missing on create |
| `message` | The error's message |
| `path` | The field the error is reported on. Defaults to the last of `fields` |
| `on` | The writes it applies to: `'create'`, `'update'` and `'adjust'`. Defaults to all three |

A write that breaks a rule answers `400 API_VALIDATION_ERROR`, and nothing is written.

An update sends only some of the fields, so when it touches one a rule reads, Core reads the others from the stored entity. The write then goes through only if those values are still the same. If another request changed them in between, Core checks again with the new values, and after three tries answers `409 TRANSACTION_CONFLICT`. So two updates at the same moment can't break a rule together.

- **Any field can be missing.** A rule is given what's stored, so write it to allow `undefined`, as above.
- **Keep it fast and pure.** A rule can run several times for one write. It can't be async, and should depend only on what it's given. One that throws refuses the write.
- **Mind busy counters.** A rule that covers an adjusted field makes every adjustment read the entity, and adjustments at the same moment can conflict. Leave them out with `on: ['create', 'update']`, or use a field's `.min()` and `.max()`, which are checked without a read.
- **Existing records aren't checked.** One that already breaks a rule can be read, and written as long as the write doesn't touch that rule's fields.

Use a rule for what must always be true. Use a [condition](#conditional-writes) for what must be true for one particular action.

## Conditional writes

Conditions are named, server-owned preconditions. The client sends only a condition name; Monorise resolves the condition to a DynamoDB condition expression and enforces it atomically.

```ts
export default defineEntity('wallet', {
  fields: {
    balance: z.number().default(0),
    status: z.enum(['pending', 'active', 'archived']).default('pending'),
  },
  adjustmentConditions: {
    withdraw: (_data, adjustments) => ({
      balance: { $gte: Math.abs(adjustments.balance ?? 0) },
    }),
  },
  updateConditions: {
    activate: { status: { $eq: 'pending' } },
    archive: (_data) => ({ status: { $ne: 'archived' } }),
  },
});
```

`adjustmentConditions` receives `(data, adjustments)` and requires every `adjustEntity` call to name a condition when the config is present:

```ts
await adjustEntity(Entity.WALLET, walletId, { balance: -500 }, {
  condition: 'withdraw',
});
```

`updateConditions` receives `(data)` and is optional for `editEntity` calls:

```ts
await editEntity(Entity.WALLET, walletId, {
  status: 'active',
  $condition: 'activate',
});
```

If a named condition is unknown, or the entity has no matching condition config, the request is rejected. A condition that does not hold returns a conflict. A condition's `data` is what's stored, without defaults filled in. Supported operators are `$eq`, `$ne`, `$gt`, `$lt`, `$gte`, `$lte`, `$exists`, and `$beginsWith`.

### Conditions that take args

When a condition needs a value from the client, such as a limit or the version the user saw, declare it as `{ args, where }`. `args` is a zod object the client's values must match. `where` is called with the parsed args after the usual arguments: `(data, args)` for an update, `(data, adjustments, args)` for an adjustment.

```ts
updateConditions: {
  // Holds while no more than max seats are taken, so lowering the capacity
  // never strands a booking. With no seatsTaken saved, it must still be absent.
  withinCapacity: {
    args: z.object({ max: z.number().int().min(0) }),
    where: (data, { max }) =>
      data.seatsTaken === undefined
        ? { seatsTaken: { $exists: false } }
        : { seatsTaken: { $lte: max } },
  },
},
adjustmentConditions: {
  // Holds while a seat is free and the event is still at the version the
  // user saw (has no version, when absent).
  takeSeat: {
    args: z.object({ version: z.number().int().min(0).optional() }),
    where: (data, adjustments, { version }) => ({
      seatsTaken: {
        $lte: (data.capacity ?? 0) - (adjustments.seatsTaken ?? 0),
      },
      version: version === undefined ? { $exists: false } : { $eq: version },
    }),
  },
},
```

The client sends the name with its args:

```ts
await editEntity(Entity.EVENT, eventId, {
  capacity: 20,
  $condition: { name: 'withinCapacity', args: { max: 20 } },
});

await adjustEntity(Entity.EVENT, eventId, { seatsTaken: 1 }, {
  condition: { name: 'takeSeat', args: { version } },
});
```

- Args are data. A client still can't send operators: only your `where` turns args into an expression. Give each arg a specific type (`z.number()`, `z.string().regex(...)`), not `z.any()`, or a client could pass an operator object where you expect a value.
- Missing args are checked as `{}`, so a condition whose args are all optional also accepts its bare name.
- Handle a missing optional arg in `where`, as `takeSeat` does with `version`. A field whose clause is `undefined` or `null` isn't checked at all, so `{ status: args.status }` with `status` left out checks nothing. An operator compared with `undefined`, such as `{ status: { $eq: args.status } }` with `status` left out, is refused as an invalid condition (400). Comparison operators (`$gt`, `$lt`, `$gte`, `$lte`) take numbers or strings, such as ISO times.
- Args that don't match the schema, and args sent to a condition that declares none, are rejected with `400 INVALID_CONDITION`.
- So is a condition the entity doesn't define, including one sent to an entity with no conditions of that kind (`updateConditions` for an update, `adjustmentConditions` for an adjustment), in a transaction too. A named condition is never dropped. In a transaction, a `condition` that's neither a name nor `{ name, args }`, such as an empty string or `null`, is refused with `400 INVALID_CONDITION`; leave it out for none.
- A plain name still works for every condition that needs no args.

## Unique fields

Fields listed in `unique` are enforced at the database level. If you try to create an entity with a duplicate unique field value, the API returns an error.

Deleting an entity frees its unique values in the same transaction, so another entity can take one straight away. This applies to `DELETE /entity/...` and to a transaction's `deleteEntity`. If another request writes one of those values at the same moment, `DELETE /entity/...` answers `409 TRANSACTION_CONFLICT`; retrying is safe.

An entity created again under a deleted entity's id keeps its unique values, and its other copies, when the replication processor cleans up after the delete late, for example on a retry. Each copy holds the `createdAt` of the entity it was written for, so the clean-up keeps the copies that hold the new entity's `createdAt` and deletes the rest.

A create can set `createdAt`: through the `createdAt` field of a create request's body, or `createAndUpdateDatetime` in a create-entity event. A create that sets the deleted entity's own `createdAt` makes the two impossible to tell apart: a row of the deleted entity that the first clean-up failed to delete then stays. The row that matters most is the deleted entity's `EMAIL#` row, which would keep mapping its old email to the new entity. A relationship written by an earlier version of Monorise doesn't hold its entities' `createdAt`. It counts as the new entity's if it was made at or after the new entity's `createdAt`, which depends on the clocks of the requests involved.

```ts
export default defineEntity('user', {
  fields: { email: z.email() },
  unique: ['email'],
});
```

If you remove a field from `unique`, the `UNIQUE#<field>#<value>` rows of existing entities stay, even after an entity is deleted, because Monorise finds them from the config. Delete them when you remove the field, or their values are still taken if you make it unique again.

You can also query entities by unique field:

```
GET /core/entity/user/unique/email/alice@example.com
```

Or using the React hook:

```ts
const { entity } = useEntityByUniqueField(Entity.USER, 'email', 'alice@example.com');
```

## Search

Search entities with the `query` parameter:

```
GET /core/entity/user?query=alice
```

Or using the React hook:

```ts
const { entities, searchField } = useEntities(Entity.USER);

// Bind to an input
<input {...searchField} placeholder="Search users..." />
```

List the fields in `search`, most-searched first. They're indexed by word, so a query reads only the entities that contain its words:

```ts
export default defineEntity('user', {
  fields: { name: z.string(), email: z.email() },
  search: ['name', 'email'],
});
```

Each field value is split into words on spaces and symbols, lowercased and with accents removed: `"José Doe"` becomes `jose`, `doe`, and `"jose@mail.com"` becomes `jose`, `mail`, `com`. Arrays are split element by element, and numbers are matched as text.

| Query | Matches |
|-------|---------|
| `john doe` | Entities with a word starting with `john` and one starting with `doe`, in any order: "John Doe", "Doe John", "Johnny Doerr" |
| `"john doe"` | Only the exact text "john doe" in one field |
| `jane@mail.com` | Text joined by symbols must appear exactly, so `mail@jane.com` doesn't match |
| `lumbing` | Nothing in "plumbing": words match from their start |

A query needs a word of at least two letters, and matches are returned newest first. All matches are returned, so you can rank them in your app. The response's `filteredCount` is the number of matches; it has no `totalCount`, since counting every entity of the type would take the scan the index avoids.

### Settings

To change the settings, use the object form:

```ts
search: { fields: ['name', 'email'], maxWords: 12 },
```

| Setting | Default | Description |
|---------|---------|-------------|
| `fields` | — | Fields to index, most-searched first |
| `maxWords` | `8` | Most words indexed per entity, filled from the first field on, after duplicates and ignored words are dropped. Words past it can't be found |
| `ignoreWords` | `DEFAULT_IGNORE_WORDS` | Words never indexed and skipped in queries (also known as stop words): `the`, `and`, `of`, `in`, `to`, `for`, … |

`maxWords` and `ignoreWords` can also be set for every entity in [`monorise.config.ts`](/getting-started#project-config-monorise-config-ts). An entity's setting replaces the global one, so extend a list by spreading it:

```ts
import { DEFAULT_IGNORE_WORDS } from 'monorise/base';

search: {
  fields: ['companyName'],
  ignoreWords: [...DEFAULT_IGNORE_WORDS, 'sdn', 'bhd'],
},
```

An ignored word can't be found on its own, so avoid words that are also names. Inside quotes it still counts as part of the phrase, and a last ignored word still matches as the start of a word while it's being typed (`and` finds "Anderson").

### Cost

Each indexed word is a copy of the entity, kept in sync by the replication processor. Every update of an entity writes up to `maxWords` extra items, whichever field changed, and its storage grows the same way. A query reads the copies under its longest word, so a long word that most entities share (like "plumbing" in a directory of plumbers) reads more than a rare one.

### Turning it on and changing it

On deploy, Monorise builds the index for existing entities whenever an entity's `search` config, or the global settings it uses, change. Until that finishes, which takes at least 90 seconds, queries on that type scan every entity, with the same results. New and updated entities are indexed as they're written. The build ends by going through the type's index rows, deleting those that shouldn't be there. If you remove `search` from an entity, or the entity itself, the next deploy deletes all of its index rows.

A part of the build that fails, for example when the table throttles, is retried twice with a growing wait. If it fails a third time, the build stops, the `<app>-<stage>-<id>-search-reindex-errors` alarm notifies the Monorise alarm topic, and the type keeps scanning. Once the cause is fixed, rebuild it with the command below. If no entity uses `search` any more, there's no alarm, but the function's logs show the error.

### Rebuilding by hand

Rebuild the index when the replication processor may have missed changes:

- **after its dead-letter queue alarm** (`<app>-<stage>-<id>-replicator-dlq-alarm`), once the cause is fixed;
- **after anything that recreates the table's stream or the processor's subscription to it.** A new subscription starts at the latest change, so those in between are never processed.

The processor finds an entity's index rows from its words before and after a change. If it misses the change that dropped a word, later changes don't reach that word's row, and neither does deleting the entity. So search can return old data, or a deleted entity, until a rebuild deletes the row:

```bash
aws lambda invoke --function-name <app>-<stage>-<id>-search-reindex \
  --payload '{"action":"start","force":true}' --cli-binary-format raw-in-base64-out /dev/null
```

## TTL (time-to-live)

Use `ttl` to have DynamoDB automatically delete an entity once it expires. The function returns the expiry as epoch seconds or a `Date`, or `undefined` for no expiry.

```ts
export default defineEntity('session', {
  fields: { userAgent: z.string().optional() },
  // Expires 30 days after it's created or last updated.
  ttl: () => Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
});
```

It can also be computed from the entity's own fields:

```ts
export default defineEntity('invite', {
  fields: { email: z.email(), expiresOn: z.iso.datetime().optional() },
  ttl: ({ data }) => (data.expiresOn ? new Date(data.expiresOn) : undefined),
});
```

`ttl` is called again on every update/upsert, using the entity's data as it will be *after* the update is applied — so a sliding-expiration TTL (e.g. extending a session on activity) works out of the box. If `ttl` returns `undefined` on an update, any existing `expiresAt` is left untouched rather than cleared.

A transaction's `createEntity` and `updateEntity` work the same way: a create stores the expiry on the entity and on every copy written with it, and an update recomputes it from the stored data merged with the change. An adjustment doesn't call `ttl`, on its own or in a transaction, so it leaves `expiresAt` as it is, even when it changes a field `ttl` reads.

An entity created in a transaction by an earlier Core has no `expiresAt`, so it never expires, and an update in a transaction didn't recompute it. Nothing backfills these entities. To give one its expiry, update it: any update calls `ttl`. Or delete it. When DynamoDB deletes an expired entity, its copies, such as its list and unique-value rows, are deleted with it.

Internally, this always writes to an `expiresAt` attribute — the same attribute name the DynamoDB table's TTL is configured on (see [SST SDK](/sst)), so there's nothing else to wire up.

The entity's copies carry the same `expiresAt`: its list row, its unique-value rows, its email row and its search rows. DynamoDB deletes each of them by its own `expiresAt`, so when an update moves the expiry, the replication processor moves it on every copy, in the same write that copies the new data. An update that moves the expiry later therefore keeps the entity in lists, keeps its unique values and email claimed, and keeps it findable by search for as long as the entity lives. Until the replication processor has run, usually within seconds, the copies still hold the old expiry. The entity's rows under related entities and its tag rows don't carry its expiry; they're deleted when the entity's removal is replicated.

Earlier versions of Core copied only the data, so a copy kept the expiry it was written with. Such a copy gets the entity's current expiry the next time the entity is updated; nothing backfills it before then. An update only refreshes copies that still exist, so a copy that DynamoDB has already deleted isn't written again.

## Transactional writes

Multiple entity operations can be executed atomically using the [`transaction`](/react#transaction) API. All operations succeed or all fail — no partial writes.

```ts
import { coreService, transactional } from 'monorise/react';

await coreService.transaction([
  transactional.createEntity('order', { ... }),
  transactional.adjustEntity('wallet', '...', { balance: -100, $condition: 'withdraw' }),
]);
```

Supported operations: `createEntity`, `updateEntity`, `adjustEntity`, `deleteEntity`, `createMutual`, `updateMutual`, `deleteMutual`. Conditions from `adjustmentConditions` and `updateConditions` are supported within transactions, so a link can change in step with a guarded counter (see [`transaction`](/react#transaction)). Events are published only after the transaction commits.

## Data layout

In DynamoDB, entities use these access patterns:

| Pattern | Key structure |
|---------|---------------|
| Entity metadata | `PK = <entityType>#<entityId>`, `SK = #METADATA#` |
| Entity list | `PK = LIST#<entityType>`, `SK = <entityType>#<entityId>` |
| Unique fields | `PK = UNIQUE#<field>#<value>`, `SK = <entityType>` |
| Search index | `PK = SEARCH#<entityType>`, `SK = <word>#<entityId>` |
