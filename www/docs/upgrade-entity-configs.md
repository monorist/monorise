# Upgrading entity configs

v2 replaces `createEntityConfig` and `createMutualConfig` with [`defineEntity`](/concepts/entities) and [`defineLink`](/concepts/mutuals#links-with-data), and moves from Zod 3 to Zod 4. A command converts your configs, and **your stored data doesn't change**.

| | v1 | v2 |
|---|---|---|
| Fields | `baseSchema` and `createSchema` | One `fields` list. Required there means required on create |
| Checks across fields | `effect`, on create and upsert only | [`rules`](/concepts/entities#rules), on every write |
| Relationships | `mutualSchema`, `createMutualSchema` and `mutualFields` | [`relations`](/concepts/mutuals#defining-mutuals) |
| Who can write a field | API key policies alone | Also [`immutable` and `serverOnly`](/concepts/entities#who-can-write-a-field) |
| Misspelt fields | Dropped without a word | Refused with a 400 |

## 1. Convert the configs

Commit your work first, since the command edits files in place. Then, with v2 and `zod@^4.6.7` installed:

```bash
npx monorise codemod monorise
```

Give it the folder that holds your entity and mutual configs. It converts what it can, and lists the rest. Each place left is marked `TODO(monorise v2)`. The usual ones are:

- **A `mutualDataProcessor`** becomes the relation's [`data` function](/concepts/mutuals#computing-link-data).
- **An `effect`** becomes one or more [rules](/concepts/entities#rules).
- **A list with `.max(1)`** can become a `one` relation, which takes an ID instead of a list. Clients then send it differently.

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
| `enrollments: [{ courseId, role }]` with `toMutualIds` | `courseIds: [{ id, data: { role } }]` |

Zod 4 has changes of its own. The ones you're most likely to meet:

- `z.record(value)` needs its key too: `z.record(z.string(), value)`.
- `{ required_error: '…' }` is now `{ error: '…' }`.
- `z.string().email()` and `z.string().datetime()` still work, but `z.email()` and `z.iso.datetime()` are preferred.
- A `z.record()` with an enum as its key needs every key. Use `z.partialRecord()` when some can be missing.

See [Zod's migration guide](https://zod.dev/v4/changelog) for the rest.

## 3. Check what behaves differently

**Writes**

- An unknown field in a create, an update, an upsert or link data answers `400`.
- An update can't empty a `required` `one` relation, or send fewer links than `min`.
- An upsert over an existing entity needs only what an update does. One that creates the entity needs what a create does.
- A rule holds for calls from your own code as well as for API requests.
- An adjustment of a field that isn't stored starts from its `.default()`, not always from 0.
- Link data sent with a relation is checked with the request, not later in the background.

**Reads**

- A field added with a `.default()` reads with it on older records.

**Gone**

| Removed | Use instead |
|---|---|
| `$where` and `allowLegacyWhere` | [`updateConditions`](/concepts/entities#conditional-writes), with [args](/concepts/entities#conditions-that-take-args) for values from the client |
| `adjustmentConstraints` | A field's `.min()` and `.max()`, or `adjustmentConditions` |
| `searchableFields` | [`search`](/concepts/entities#search). It matches from the start of a word, not anywhere in the text |
| `authMethod` | Your auth library |
| Two fields linking to the same entity type | One relation, with the difference in the [link's data](/concepts/mutuals#links-with-data) |

Turning `searchableFields` into `search` builds an index on the first deploy. Until it's built, queries on that type scan its entities, with the same results.

## 4. Lock down fields

After the conversion every field can be written by clients, as before. Look for fields that shouldn't be, and mark them:

- counters, totals and statuses your backend sets: `serverOnly`
- codes, owners and anything that identifies the record: `immutable`

If your proxy calls Core with a `full` key, those two don't limit what it forwards. See [Who can write a field](/concepts/entities#who-can-write-a-field).
