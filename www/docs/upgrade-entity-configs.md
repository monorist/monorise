# Upgrading entity configs

v2 replaces `createEntityConfig` and `createMutualConfig` with [`defineEntity`](/concepts/entities) and [`defineMutual`](/concepts/mutuals#mutuals-with-data), and moves from Zod 3 to Zod 4. A command converts your configs, and **your stored data doesn't change**.

| | v1 | v2 |
|---|---|---|
| Fields | `baseSchema` and `createSchema` | One `fields` list. Required there means required on create |
| Checks across fields | `effect`, on create and upsert only | [`rules`](/concepts/entities#rules), on every write |
| Relationships | `mutualSchema`, `createMutualSchema` and `mutualFields` | [`mutuals`](/concepts/mutuals#defining-mutuals) |
| Who can write a field | API key policies alone | Also [`immutable` and `serverOnly`](/concepts/entities#who-can-write-a-field) |
| Misspelt fields | Dropped without a word | Refused with a 400 |

::: warning If you use `?asEntity=` or `options.asEntity`
Check that each pair you pass it for has a `defineMutual` with that `asEntity`. Add the missing ones as part of the upgrade. A change to a mutual's data is only checked against the entity its `defineMutual` names, and that goes for mutuals you made before. Without one, changes to those mutuals aren't checked, and are still copied to their entities.
:::

## 1. Convert the configs

Commit your work first, since the command edits files in place. Then, with v2 and `zod@^4.6.7` installed:

```bash
npx monorise codemod monorise
```

Give it the folder that holds your entity and mutual configs. It converts what it can, and lists the rest. Each place left is marked `TODO(monorise v2)`. The usual ones are:

- **A `mutualDataProcessor`** becomes the mutual field's [`data` function](/concepts/mutuals#computing-mutual-data). Its arguments changed: `(ids, current)` with `current.mutualData` is now `({ ids, current })`, where `current` is the mutual's data itself.
- **An `effect`** becomes one or more [rules](/concepts/entities#rules).
- **A list's length.** `.min()`, `.max()`, `.length()` and `.nonempty()` become the mutual field's `min` and `max`. A list with `max: 1` can also become a `one` mutual field, which takes an ID instead of a list. Clients then send it differently.
- **Any other check on a mutual field.** A mutual field has only `one`, `required`, `min` and `max`. These aren't carried over, so do them in your proxy or your own route:
  - A check on the IDs, such as `z.string().uuid()` or an enum. Any ID that isn't empty is taken.
  - A `.refine()`, `.superRefine()` or `.transform()` on the list. A [rule](/concepts/entities#rules) can't replace it, as rules see only `fields`.
  - A `.default()` with IDs in it, and `null` for a list.
  - A custom error message.
- **A mutual field that `mutualSchema` and `createMutualSchema` validated differently.** One set of options now holds for creates and updates. The command keeps the stricter limits.
- **A field that `baseSchema` and `createSchema` validated differently.** The first held for updates and the second for creates. One validator now holds for both, and the command keeps the one from `createSchema`. If stored values wouldn't pass it, loosen it.
- **A `.default()` inside `.partial()`.** Zod 3 never applied it and Zod 4 does. Remove the default to keep the old behaviour.
- **An `authMethod`.** See [Emails that must stay unique](#emails-that-must-stay-unique).

A mutual without a `name` gets one from its two entities, such as `order-product`. If you use [analytics](/concepts/analytics), that starts a dataset for it.

In a file that already has something named `mutual`, it imports the `mutual` helper as `mutualOf`.

It rewrites files in place, so it stops unless each of them is committed to git. `--force` converts them anyway.

It also lists places where Zod 4 behaves differently and TypeScript may not notice, such as a `z.record()` with an enum as its key. To check your apps and services too, run it once more over the whole project: `npx monorise codemod .`

Run your formatter afterwards, then:

```bash
npx monorise build
```

The build names any config that isn't valid.

## 2. Update your code

| v1 | v2 |
|---|---|
| `import { z } from 'zod/v4'` | `import * as z from 'zod'` |
| `FormSchema[Entity.USER]` | `Schemas[Entity.USER].create`, or `.update` for an edit form |
| `userConfig.finalSchema`, `.baseSchema` | `Schemas[Entity.USER].stored`, which has no rules |
| `EntityConfig as Record<Entity, MonoriseEntityConfig>` | `EntityConfig as Record<Entity, AnyEntity>` |
| `config.tags.find((tag) => tag.name === 'status').processor` | `config.tags.status` |
| `EntitySchemaMap[Entity.USER]` for a body to create | `EntityCreateMap[Entity.USER]`. The first is what a read returns, which has no mutual fields |
| `config.updateConditions as { publish: … }` | `config.updateConditions as unknown as { publish: … }`. Its type no longer lists the names |
| `resolveEffectiveMutualSchema(mutualSchema, createMutualSchema)` | `deriveSchemas(config).create` or `.update`, which include the mutual fields |
| The types `MutualConfigInput` and `ApiKeyPolicyEntityConfig` | `MutualDefinition` and `AnyEntity` |
| `enrollments: [{ courseId, role }]` with `toMutualIds` | `courseIds: [{ id, data: { role } }]` |

Zod 4 has changes of its own. The ones you're most likely to meet:

- `z.record(value)` needs its key too: `z.record(z.string(), value)`.
- `{ required_error: '…' }` is now `{ error: '…' }`.
- `z.string().email()` and `z.string().datetime()` still work, but `z.email()` and `z.iso.datetime()` are preferred.
- `.required()` on an object wraps each optional field instead of unwrapping it, so `.shape.name.min(1)` no longer works on the result and a missing value gets Zod's own message. Use `.shape.name.unwrap()`, or pick a field that's already required.
- `z.ZodTypeDef` is gone: `z.ZodType<Output, z.ZodTypeDef, Input>` is now `z.ZodType<Output, Input>`.
- `z.string().transform(Number)`, `z.date()` and `z.custom()` can't be fields: their values can't be stored as they're described. Transform in your own code, and store dates as ISO strings.
- A `z.record()` with an enum as its key needs every key. Use `z.partialRecord()` when some can be missing.

See [Zod's migration guide](https://zod.dev/v4/changelog) for the rest.

## 3. Check what behaves differently

**Writes**

- An unknown field in a create, an update, an upsert or mutual data answers `400`.
- An update refuses a value a field's `.catch()` would replace, instead of writing the fallback over what's stored. A create still takes the fallback.
- An update can't empty a `required` `one` mutual field, or send fewer mutuals than `min` or more than `max`.
- An upsert over an existing entity needs only what an update does. One that creates the entity needs what a create does.
- A rule holds for calls from your own code as well as for API requests.
- An adjustment of a field that isn't stored starts from its `.default()`, not always from 0.
- Mutual data sent with a mutual field is checked with the request. So is a new mutual that lacks data it requires. Data that a mutual field's `data` function returns is checked when the mutual is written, in the background.
- `?asEntity=`, or `options.asEntity` in your own code, can only repeat the `asEntity` in the pair's `defineMutual`.
- `maxObjectUpdateLevel` can't be used on a mutual stored as an entity that has rules.
- The proxy shows your rules a mutual `update` for mutual data sent with a mutual field in an update.

**Events**

- Deploy when few relationship updates are waiting in the queue. One sent before the upgrade still makes and removes its mutuals, but data that a `mutualDataProcessor` took from `toMutualIds` items isn't carried over as `sent`. It arrives as `context`.

**Reads**

- A field added with a `.default()` reads with it on older records.

**Gone**

| Removed | Use instead |
|---|---|
| `$where` and `allowLegacyWhere` | [`updateConditions`](/concepts/entities#conditional-writes), with [args](/concepts/entities#conditions-that-take-args) for values from the client |
| `adjustmentConstraints` | A field's `.min()` and `.max()`, or `adjustmentConditions` |
| `searchableFields` | [`search`](/concepts/entities#search). It matches from the start of a word, not anywhere in the text |
| `authMethod` | Your auth library |
| Two fields linking to the same entity type | One mutual field, with the difference in the [mutual's data](/concepts/mutuals#mutuals-with-data) |

Turning `searchableFields` into `search` builds an index on the first deploy. Until it's built, queries on that type scan its entities, with the same results.

### Tests that read configs

`deriveSchemas` and `mutualSchemas` from `monorise/base` give the schemas Core checks bodies with:

```ts
import { deriveSchemas, mutualSchemas } from 'monorise/base';

const { create, update, serverCreate, serverUpdate } = deriveSchemas(order);
expect(create.safeParse({ title: '' }).success).toBe(false);
expect(mutualSchemas(orderItem).create.parse({ quantity: 1 })).toEqual({ quantity: 1 });

order.unique;                       // was uniqueFields
order.tags.status({ data, … });     // was the tag's processor
order.ttl?.({ data, … });           // was ttl.processor
```

`create` and `update` are what clients can send. The `server` ones take `serverOnly` fields too. Unlike `baseSchema`, they refuse unknown fields.

### Emails that must stay unique

`authMethod: { email }` kept emails unique through records of its own. Put `'email'` in [`unique`](/concepts/entities#unique-fields) instead. Entities written before that hold no claim on their email, so another could take it until they're next given one. Before you rely on it, write a claim for each: change its email to a placeholder and back.

### From an earlier 2.0 pre-release

Let the relationship and tree queues, and their dead-letter queues, empty before you deploy. The events in them have the old shape. Coming from 1.x there's nothing to do.

In proxy rules, `kind: 'relationship'` is now `kind: 'mutual'`, and `RelationshipOperation`, `RelationshipAction` and `RelationshipRules` are `MutualOperation`, `MutualAction` and `MutualRules`. TypeScript reports the old ones. In a rule it doesn't check, look for `'relationship'` yourself: a comparison with it no longer matches, so the rule could allow or refuse the wrong requests.

## 4. Lock down fields

After the conversion every field can be written by clients, as before. Look for fields that shouldn't be, and mark them:

- counters, totals and statuses your backend sets: `serverOnly`
- codes, owners and anything that identifies the record: `immutable`

If your proxy calls Core with a `full` key, those two don't limit what it forwards. See [Who can write a field](/concepts/entities#who-can-write-a-field).
