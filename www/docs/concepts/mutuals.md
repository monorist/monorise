# Mutuals

A **mutual** is a connection between two entities, such as a student and a course. It's called mutual because it belongs to both sides: create it once, and you can read it from the student or from the course. If you've used a relational database, it does the job of a many-to-many join table.

A mutual can also hold data of its own, which belongs to neither entity alone, such as a student's role or grade in one course.

These are the names you'll meet:

| Name | What it is |
|---|---|
| **Mutual** | One connection, such as Alice's enrollment in Biology |
| **Mutual data** (`mutualData`) | What that connection stores, such as `{ role: 'student' }` |
| **Mutual field** | A field in an entity's `mutuals`, such as `courseIds`, that creates and removes its mutuals by ID |
| **`defineMutual`** | Defines the mutual between two entity types once, when it has data |

## Key characteristics

- Represents a **relationship** between two distinct entities
- The relationship itself can **store data** (e.g., roles, timestamps, status)
- Supports querying **from either direction** — just swap the arguments
- Can be **converted into a standalone entity** when richer modeling is needed
- Enables **flexible relationship modeling**, such as many-to-many or stateful interactions

## Example

Imagine a database for a school:

- `Student` is an entity
- `Course` is an entity
- An **enrollment** mutual connects them

Instead of just linking them, you may want to store:

- Date of enrollment
- Grade
- Completion status

Now `Enrollment` becomes a **mutual**, holding data about the relationship. Later, you can even **promote Enrollment to a full entity** — which allows it to have its own tags or mutuals (like approvals or certifications).

## Defining mutuals

A relationship starts as a field in an entity's `mutuals`. When the mutual carries no data of its own, name the other entity:

```ts
import { defineEntity, mutual } from 'monorise/base';

export default defineEntity('project', {
  fields: { name: z.string() },
  mutuals: {
    teamId: mutual('team', { one: true, required: true }),
    memberIds: mutual('user'),
  },
});
```

Creating a project with `memberIds: ['u1', 'u2']` links it to both users. The field isn't stored on the project or returned when you read it: [query the relationship](#querying-mutuals-api) instead.

| Option | Description |
|---|---|
| `one` | At most one mutual: the field takes an ID instead of a list, or `null` for none |
| `required` | Must be sent on create. An update may leave it out, but can't clear a required `one` |
| `min` | The fewest mutuals the list takes, on create and update. Not with `one` |
| `max` | The most mutuals the list takes, on create and update. Not with `one` |
| `data` | Data the field gives its mutuals (see [Computing mutual data](#computing-mutual-data)) |

An update that sends the field replaces the list: mutuals not in it are removed. One that leaves it out changes no mutuals.

**A mutual field's options hold for its own field.** `one`, `required`, `min` and `max` are checked when an entity is written with that field. They aren't checked when a mutual is made or removed from the other entity's side, through the `/mutual` routes, or by a transaction's relationship operations. To hold callers to a limit, see [how the proxy checks mutual fields](/proxy#operations).

### Mutuals with data

When the relationship has data, define the mutual once with `defineMutual`, and use it from either entity, or both:

```ts
// monorise/mutuals/enrollment.ts
import { defineMutual } from 'monorise/base';
import * as z from 'zod';

export default defineMutual({
  name: 'enrollment',
  between: ['student', 'course'],
  data: z.object({
    role: z.enum(['student', 'auditor']).default('student'),
    grade: z.string().optional(),
  }),
});
```

```ts
// monorise/configs/student.ts
export default defineEntity('student', {
  fields: { name: z.string() },
  mutuals: { courseIds: mutual(enrollment) },
});

// monorise/configs/course.ts
export default defineEntity('course', {
  fields: { title: z.string() },
  mutuals: { studentIds: mutual(enrollment) },
});
```

The mutual's data is then checked wherever it's written, and typed wherever it's read. A new mutual gets its defaults. Unknown keys are refused.

**Two entities have one mutual.** An entity can't have two mutual fields to the same type, such as `ownerIds` and `memberIds` both linking to `user`, because each list would remove the other's mutuals. Use one mutual field and tell its kinds apart by the mutual's data, such as a `role`. `monorise build` also fails when two configs link the same pair in different ways.

### Sending data with a mutual

An item in a mutual field can be an ID, or an ID with data for that mutual:

```ts
await createEntity(Entity.STUDENT, {
  name: 'Alice',
  courseIds: ['course-1', { id: 'course-2', data: { role: 'auditor' } }],
});
```

On an update, a mutual the list keeps has its data changed only in the keys you send. `'course-2'` on its own leaves that mutual's data as it is.

### Computing mutual data

`data` on a mutual field gives its mutuals data of its own. A constant is set on every mutual the field makes or keeps:

```ts
mutuals: { courseIds: mutual(enrollment, { data: { role: 'student' } }) }
```

A function computes it for each mutual:

```ts
mutuals: {
  courseIds: mutual(enrollment, {
    data: ({ id, ids, current, sent, context }) => ({
      ...sent,
      role: sent?.role ?? current?.role ?? 'student',
    }),
  }),
}
```

| Given | |
|---|---|
| `id` | The linked entity's ID |
| `ids` | Every ID the mutual field has after the write |
| `current` | The mutual data as stored, for a mutual the write keeps. A field with a default can be missing on an older mutual |
| `sent` | The data the body sent with this ID |
| `context` | What a [tree's](/concepts/trees) processors passed on, if one made this write |

What `data` sets wins over what the body sent. With a function, the body's data is used only if the function returns it, as `...sent` does above.

It runs in the background, after the write that sent the mutual field, and for kept mutuals too. What it returns is merged into a kept mutual's data one key deep. A key it leaves out keeps its stored value. If it returns data the mutual doesn't accept, it's retried and then sent to the dead-letter queue.

A mutual that an update keeps, and whose data doesn't change, isn't written: it keeps its `mutualUpdatedAt`, and no live update is sent for it. When both entity types have a mutual field for it, it does get the update's `mutualUpdatedAt`, which stops an older update from the other side that arrives late from removing it.

### Analytics names

With Athena analytics enabled, a mutual's `name` is also its dataset name: `name: 'enrollment'` creates `enrollment_mutuals` for current state and `enrollment_mutual_changes` for history. Names must remain unique after SQL identifier normalization. A mutual field made with an entity's name instead of a `defineMutual` has no dataset, and the generator warns about it.

## Querying mutuals (API)

```
# List all courses for a student
GET /core/mutual/student/:studentId/course

# List all students in a course
GET /core/mutual/course/:courseId/student

# Get a specific mutual relationship
GET /core/mutual/student/:studentId/course/:courseId
```

## Querying mutuals (React)

Use the `useMutuals` hook. The key insight: **swap the arguments to query the reverse direction**.

### List related entities

```ts
// All courses for a student
const { mutuals: courses, isLoading } = useMutuals(
  Entity.STUDENT,   // byEntityType
  Entity.COURSE,    // entityType
  studentId,        // byEntityId
);

// courses[0].data → course data (name, description, etc.)
// courses[0].entityId → course ID
// courses[0].mutualData → relationship data
```

### Reverse direction — just swap the arguments

```ts
// All students in a course — same hook, swapped arguments
const { mutuals: students, isLoading } = useMutuals(
  Entity.COURSE,    // byEntityType (swapped)
  Entity.STUDENT,   // entityType (swapped)
  courseId,         // byEntityId
);

// students[0].data → student data (name, email, etc.)
// students[0].entityId → student ID
```

::: tip
You don't need any extra configuration to query the reverse direction. Monorise stores mutual records in both directions automatically, so `useMutuals(A, B, aId)` and `useMutuals(B, A, bId)` both work out of the box.
:::

### Get a single mutual

```ts
const { mutual, isLoading } = useMutual(
  Entity.STUDENT,
  Entity.COURSE,
  studentId,
  courseId,
);

// mutual.data → course data
// mutual.mutualData → relationship-specific data (role, grade, etc.)
```

### Pagination

```ts
const { mutuals, lastKey, listMore } = useMutuals(
  Entity.STUDENT,
  Entity.COURSE,
  studentId,
);

// Load more when user scrolls to bottom
if (lastKey) {
  listMore();
}
```

### Creating mutuals

Create a mutual directly, with the data it takes:

```ts
await createMutual(
  Entity.STUDENT,
  Entity.COURSE,
  studentId,
  courseId,
  { role: 'auditor' }, // mutual data
);
```

## Mutual data

Each mutual object returned by hooks contains:

```ts
{
  entityId: string;         // the related entity's ID
  entityType: Entity;       // the related entity's type
  byEntityId: string;       // the source entity's ID
  byEntityType: Entity;     // the source entity's type
  mutualId: string;         // unique mutual record ID
  data: EntitySchemaMap[T]; // the related entity's data (strongly typed)
  mutualData: MutualData;   // the mutual's data (strongly typed)
  createdAt: string;
  updatedAt: string;
  mutualUpdatedAt: string;
  dataUpdatedAt?: string;   // the version of data: the related entity's updatedAt when copied
}
```

::: warning Mutual data that changes on its own
Mutual fields are applied in the background, and only the newest update of a list is sure to be. If two updates of the same list are sent close together, mutual data that only the older one carried can be lost. Change the data of one mutual with [`editMutual`](/react#mutual-actions) or `updateMutual`.
:::

## Advanced: materializing a mutual as an entity (`asEntity`)

By default, finding mutuals means scanning and filtering edges from one side (`GET /core/mutual/student/:studentId/course`, or the reverse). That's fine for "all courses for this student", but there's no way to ask "all enrollments with role `auditor`" without listing every mutual and filtering in application code.

`asEntity` solves this by materializing the mutual relationship itself as a real, independently-queryable `Entity` whenever it's created — whether imperatively via `MutualService.createMutual` or by a mutual field that uses it. Once it's an entity, it can declare its own [`tags`](/concepts/tags) for indexed group/sort-value lookups, exactly like any other entity.

Set `asEntity` in the pair's `defineMutual` to the name of the entity type to store it as:

```ts
// monorise/configs/enrollment.ts
export default defineEntity('enrollment', {
  fields: { role: z.enum(['student', 'auditor']) },
  tags: { role: ({ data }) => [{ group: data.role }] },
});

// monorise/mutuals/enrollment.ts
export default defineMutual({
  name: 'enrollment',
  between: ['student', 'course'],
  asEntity: 'enrollment',
});
```

This is the only place to set it. `?asEntity=` on a request, and `options.asEntity` in your own code, can only repeat the mutual's.

The entity's `fields` are the mutual's data, so leave out the mutual's own `data`: setting both is an error. The entity's [rules](/concepts/entities#rules) hold for the mutual's data too. A mutual field that changes a kept mutual's data is applied in the background, so there a broken rule isn't an error in the response: the change is retried, then sent to the dead-letter queue.

When `asEntity` is set, creating the mutual also creates a real `Entity`: `entityType = asEntity`, `entityId = <the mutual's own generated ulid>`, `data = <the mutual's own parsed mutualData>`.

That entity is written in the **same DynamoDB transaction** as the mutual itself, and its `afterCreateEntityHook` (tags and mutual fields) fires immediately after the commit. Either both records land or neither does, so a business flow can read the materialized entity the moment `createMutual` returns — an immediate redirect to `GET /entity/enrollment/:id` is safe — and there is never a committed mutual whose projection is missing.

When a relationship field creates the mutual (the mutual processor), and the run fails after the transaction commits but before the hook has sent the projection's events, the retry runs the hook again for the projection already written. A run can fail after the hook too, so the projection's `ENTITY_CREATED` and relationship events can arrive twice. Like any event, handle them idempotently.

The cost is honest but real: a `TransactWriteItems` consumes **2x the write capacity** of a plain write and adds some latency. The transaction stays small regardless of how many relationships you're wiring — the processor for mutual fields issues one transaction per mutual, so it's roughly 5 items against DynamoDB's 100-item transaction limit, not one giant transaction for the whole array. That extra WCU buys a projection that cannot silently diverge from the edge it projects.

::: warning The synthetic entity is read-only — never update or delete it directly
Once materialized, the entity is a **projection** of the mutual, not an independent record. Never call `updateEntity`, `deleteEntity`, or any other direct entity API on it — always [update or delete the mutual](#querying-mutuals-react) instead.

Changes to the mutual propagate to the synthetic entity on their own — this isn't something `asEntity` implements itself, it rides on the same DynamoDB Streams [replication mechanism](/architecture#data-layout-cheat-sheet) (`R1PK`/`R2PK`) that already keeps denormalized entity data in sync elsewhere in this codebase. **Updates and deletes propagate on very different timescales, though:**

- **Updates** — `updateMutual` writes new `mutualData`, the stream's `MODIFY` record fires, and replication copies it onto the entity. Asynchronous and eventually consistent, but prompt: expect a delay on the order of seconds.
- **Deletes** — `deleteMutual` is a **soft delete**. It sets `expiresAt` on the mutual (also a `MODIFY`, which replication treats as a data update, not a removal). The synthetic entity is only removed once DynamoDB's TTL sweep physically deletes the mutual item and emits a `REMOVE` record. **AWS gives no timing guarantee for that sweep — it typically happens within 48 hours of expiry, not immediately.** Until then the synthetic entity remains fully readable: `getEntity`, `queryEntities`, and `tags` lookups all still return it.

That delete lag is not specific to `asEntity` — no entity read path in this codebase filters on `expiresAt`, so the [general entity TTL](/concepts/entities#ttl-time-to-live) feature behaves identically. But it matters more here, because indexed `tags` lookups are the reason to reach for `asEntity` in the first place. **If your reads must not see deleted relationships, don't rely on the entity disappearing** — either filter the results against the mutual side (`listEntitiesByEntity` and the mutual write guards *do* gate on `attribute_not_exists(expiresAt)`, so the mutual reads as gone immediately), or carry an explicit status field in the entity's own `data` and filter on that.
:::

Because the whole point of `asEntity` is indexed lookup, pair it with [`tags`](/concepts/tags) on the materialized entity's own config — that's what turns "all enrollments" into "all enrollments with role `auditor`, sorted by enrollment date" in O(1).

## Data layout

| Pattern | Key structure |
|---------|---------------|
| Mutual record | `MUTUAL#<id>` primary item |
| Directional lookup | `byEntity -> entity` and the reverse |
