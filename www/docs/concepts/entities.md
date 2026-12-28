# Entities

An **entity** is a distinct, identifiable object or concept that can have data stored about it. Entities are the primary building blocks of your data model.

## Example

If you're modeling a bookstore, you might define entities such as:

- `book` — represents an item in your inventory
- `author` — represents a person who wrote a book
- `customer` — represents someone who buys books

## Defining an entity

Each entity is defined using `createEntityConfig` with a Zod schema:

```ts
import { createEntityConfig } from 'monorise/base';
import { z } from 'zod/v4';

const baseSchema = z
  .object({
    name: z.string().min(1),
    email: z.string().email(),
    role: z.enum(['admin', 'member']),
  })
  .partial();

const createSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
});

const config = createEntityConfig({
  name: 'user',
  displayName: 'User',
  baseSchema,
  createSchema,
  searchableFields: ['name', 'email'],
  uniqueFields: ['email'],
});

export default config;
```

## Configuration fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | `string` | Yes | Unique kebab-case identifier (e.g., `'user'`, `'learning-activity'`) |
| `displayName` | `string` | Yes | Human-readable name |
| `baseSchema` | `z.ZodObject` | Yes | All possible fields (`.partial()` for updates) |
| `createSchema` | `z.ZodObject` | No | Minimum required fields for creation |
| `search` | `object` | No | Fields indexed by word, so `?query=` reads only matching entities (see [Search](#search)) |
| `searchableFields` | `string[]` | No | Fields `?query=` matches by scanning every entity (see [Search](#search)). Can't be combined with `search` |
| `uniqueFields` | `string[]` | No | Fields that must be unique per entity type |
| `mutual` | `object` | No | Mutual relationship configuration (see [Mutuals](/concepts/mutuals)) |
| `tags` | `array` | No | Tag access patterns (see [Tags](/concepts/tags)) |
| `adjustmentConditions` | `object` | No | Named conditions for [`adjustEntity`](/react#adjustentity) — enforces preconditions on numeric adjustments |
| `updateConditions` | `object` | No | Named conditions for [`editEntity`](/react#editentity) — enforces preconditions on updates |
| `allowLegacyWhere` | `boolean` | No | Opt in to accepting raw `$where` on `editEntity` (deprecated, disabled by default — see [Conditional updates](/react#editentity)) |
| `effect` | `function` | No | Applies a final Zod refinement to the merged entity schema |
| `ttl` | `object` | No | DynamoDB TTL config — see [TTL](#ttl-time-to-live) below |

## Conditional writes

Conditions are named, server-owned preconditions. The client sends only a condition name; Monorise resolves the condition to a DynamoDB condition expression and enforces it atomically.

```ts
const config = createEntityConfig({
  name: 'wallet',
  displayName: 'Wallet',
  baseSchema: z.object({
    balance: z.number(),
    status: z.enum(['pending', 'active', 'archived']),
  }).partial(),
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

If a named condition is unknown, or the entity has no matching condition config, the request is rejected. A condition that does not hold returns a conflict. Supported operators are `$eq`, `$ne`, `$gt`, `$lt`, `$gte`, `$lte`, `$exists`, and `$beginsWith`.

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

::: warning Legacy conditions
`adjustmentConstraints` and raw `$where` are deprecated compatibility mechanisms. An entity's `adjustmentConstraints` apply when it has no `adjustmentConditions`, to its adjustments on their own and in transactions alike. `$where` is disabled by default; prefer named `adjustmentConditions` and `updateConditions` for all new code.
:::

## Advanced validation

Use `effect` when validation depends on the final merged entity schema rather than one individual field. It checks the body of a create and of an upsert (`PUT`), whether the upsert creates the entity or overwrites it. A partial update (`PATCH`) isn't checked against it:

```ts
const config = createEntityConfig({
  name: 'invite',
  displayName: 'Invite',
  baseSchema,
  effect: (schema) => schema.refine(
    (data) => !data.expiresAt || !data.createdAt || data.expiresAt > data.createdAt,
    'expiresAt must be after createdAt',
  ),
});
```

Write the check so it allows a field to be missing, as this one does. An upsert that overwrites an entity can leave out a relationship that `createMutualSchema` requires, and the `effect` still runs on it. If the `effect` throws, the upsert answers `400 API_VALIDATION_ERROR` and writes nothing.

## Unique fields

Fields listed in `uniqueFields` are enforced at the database level. If you try to create an entity with a duplicate unique field value, the API returns an error.

Deleting an entity frees its unique values in the same transaction, so another entity can take one straight away. This applies to `DELETE /entity/...` and to a transaction's `deleteEntity`. If another request writes one of those values at the same moment, `DELETE /entity/...` answers `409 TRANSACTION_CONFLICT`; retrying is safe.

An entity created again under a deleted entity's id keeps its unique values, and its other copies, when the replication processor cleans up after the delete late, for example on a retry. Each copy holds the `createdAt` of the entity it was written for, so the clean-up keeps the copies that hold the new entity's `createdAt` and deletes the rest.

A create can set `createdAt`: through the `createdAt` field of a create request's body, or `createAndUpdateDatetime` in a create-entity event. A create that sets the deleted entity's own `createdAt` makes the two impossible to tell apart: a row of the deleted entity that the first clean-up failed to delete then stays. The row that matters most is the deleted entity's `EMAIL#` row, which would keep mapping its old email to the new entity. A relationship written by an earlier version of Monorise doesn't hold its entities' `createdAt`. It counts as the new entity's if it was made at or after the new entity's `createdAt`, which depends on the clocks of the requests involved.

```ts
const config = createEntityConfig({
  name: 'user',
  displayName: 'User',
  baseSchema,
  uniqueFields: ['email'],
});
```

If you remove a field from `uniqueFields`, the `UNIQUE#<field>#<value>` rows of existing entities stay, even after an entity is deleted, because Monorise finds them from the config. Delete them when you remove the field, or their values are still taken if you make it unique again.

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

There are two ways to choose the fields a query matches. `search` indexes them by word, so a query reads only the entities that contain its words. `searchableFields` reads every entity of the type on each query, which gets slow and costly as the type grows. An entity uses one or the other.

### Indexed search (`search`)

```ts
const config = createEntityConfig({
  name: 'user',
  displayName: 'User',
  baseSchema,
  search: {
    fields: [{ field: 'name' }, { field: 'email' }],
  },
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

#### Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `fields` | — | Fields to index, most-searched first. `match` defaults to `'words'`, the only mode for now |
| `maxWords` | `8` | Most words indexed per entity, filled from the first field on, after duplicates and ignored words are dropped. Words past it can't be found |
| `ignoreWords` | `DEFAULT_IGNORE_WORDS` | Words never indexed and skipped in queries (also known as stop words): `the`, `and`, `of`, `in`, `to`, `for`, … |

`maxWords` and `ignoreWords` can also be set for every entity in [`monorise.config.ts`](/getting-started#project-config-monorise-config-ts). An entity's setting replaces the global one, so extend a list by spreading it:

```ts
import { DEFAULT_IGNORE_WORDS } from 'monorise/base';

search: {
  fields: [{ field: 'companyName' }],
  ignoreWords: [...DEFAULT_IGNORE_WORDS, 'sdn', 'bhd'],
},
```

An ignored word can't be found on its own, so avoid words that are also names. Inside quotes it still counts as part of the phrase, and a last ignored word still matches as the start of a word while it's being typed (`and` finds "Anderson").

#### Cost

Each indexed word is a copy of the entity, kept in sync by the replication processor. Every update of an entity writes up to `maxWords` extra items, whichever field changed, and its storage grows the same way. A query reads the copies under its longest word, so a long word that most entities share (like "plumbing" in a directory of plumbers) reads more than a rare one.

#### Turning it on and changing it

On deploy, Monorise builds the index for existing entities whenever an entity's `search` config, or the global settings it uses, change. Until that finishes, which takes at least 90 seconds, queries on that type scan every entity, with the same results. New and updated entities are indexed as they're written. The build ends by going through the type's index rows, deleting those that shouldn't be there. If you remove `search` from an entity, or the entity itself, the next deploy deletes all of its index rows.

A part of the build that fails, for example when the table throttles, is retried twice with a growing wait. If it fails a third time, the build stops, the `<app>-<stage>-<id>-search-reindex-errors` alarm notifies the Monorise alarm topic, and the type keeps scanning. Once the cause is fixed, rebuild it with the command below. If no entity uses `search` any more, there's no alarm, but the function's logs show the error.

#### Rebuilding by hand

Rebuild the index when the replication processor may have missed changes:

- **after its dead-letter queue alarm** (`<app>-<stage>-<id>-replicator-dlq-alarm`), once the cause is fixed;
- **after anything that recreates the table's stream or the processor's subscription to it.** A new subscription starts at the latest change, so those in between are never processed.

The processor finds an entity's index rows from its words before and after a change. If it misses the change that dropped a word, later changes don't reach that word's row, and neither does deleting the entity. So search can return old data, or a deleted entity, until a rebuild deletes the row:

```bash
aws lambda invoke --function-name <app>-<stage>-<id>-search-reindex \
  --payload '{"action":"start","force":true}' --cli-binary-format raw-in-base64-out /dev/null
```

### Scanned search (`searchableFields`)

```ts
searchableFields: ['name', 'email'],
```

Each query reads every entity of the type and matches the query, lowercased, anywhere in the listed fields. It needs no index and suits small types; switch to `search` as the type grows.

## TTL (time-to-live)

Use `ttl.processor` to have DynamoDB automatically delete an entity once it expires. The processor returns the expiry as epoch seconds or a `Date` — return `undefined` for no expiry.

```ts
const config = createEntityConfig({
  name: 'session',
  displayName: 'Session',
  baseSchema,
  ttl: {
    // fixed 30-day TTL from creation/each update
    processor: () => Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  },
});
```

TTL can also be data-driven, computed from the entity's own fields:

```ts
const config = createEntityConfig({
  name: 'invite',
  displayName: 'Invite',
  baseSchema,
  ttl: {
    processor: (entity) => {
      return entity.data.expiresOn
        ? new Date(entity.data.expiresOn)
        : undefined;
    },
  },
});
```

`processor` is called again on every update/upsert, using the entity's data as it will be *after* the update is applied — so a sliding-expiration TTL (e.g. extending a session on activity) works out of the box. If `processor` returns `undefined` on an update, any existing `expiresAt` is left untouched rather than cleared.

A transaction's `createEntity` and `updateEntity` work the same way: a create stores the expiry on the entity and on every copy written with it, and an update recomputes it from the stored data merged with the change. An adjustment doesn't call `processor`, on its own or in a transaction, so it leaves `expiresAt` as it is, even when it changes a field `processor` reads.

An entity created in a transaction by an earlier Core has no `expiresAt`, so it never expires, and an update in a transaction didn't recompute it. Nothing backfills these entities. To give one its expiry, update it: any update calls `processor`. Or delete it. When DynamoDB deletes an expired entity, its copies, such as its list and unique-value rows, are deleted with it.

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
