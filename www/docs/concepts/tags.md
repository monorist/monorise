# Tags

Tags enable **additional access patterns** beyond the default entity list. While every entity can be listed and fetched by ID, tags let you query subsets of entities by group, sorted by a value — without scanning the entire table.

For example, without tags you can only do:
- List all organisations
- Get organisation by ID

With tags, you can also do:
- List all organisations **of type "club"**
- List all organisations **in a specific country, sorted by creation date**
- List all orders **with status "pending", sorted by amount**

Tags are powered by a **tag processor** that runs automatically whenever an entity is created or updated, keeping tag indexes in sync.

## Key characteristics

- Tags are attached to a **single type of entity**
- Each tag has a **name** and a function that produces entries with optional `group` and `sortValue`
- An entity can have **multiple tags** across different dimensions
- Tags support **filtering by group** and **range queries on sortValue**
- The tag processor runs automatically on create/update — no manual indexing needed

## Defining tags

Tags are configured in your entity config. Each is a name and a function that takes the entity and returns an array of tag entries.

### Group only (filter by category)

Use `group` when you want to filter entities by a category:

```ts
export default defineEntity('organisation', {
  fields: { name: z.string(), type: z.string() },
  tags: {
    type: (entity) => [{ group: entity.data.type }],
  },
});
```

This lets you query: *"Give me all organisations of type club"*

### Sort value only (range queries)

Use `sortValue` when you want to sort or query a range without grouping:

```ts
tags: {
  created: (entity) => [{ sortValue: entity.createdAt }],
},
```

This lets you query: *"Give me all organisations created between Jan and March 2025"*. With no range, the listing returns the whole tag.

### Group + sort value (filter and sort)

Combine both for filtered, sorted queries:

```ts
tags: {
  'region-activation': ({ data }) => [
    { group: data.region, sortValue: data.activatedAt },
  ],
},
```

This lets you query: *"Give me all organisations in eu-west-1, sorted by activation date"*

### Multiple entries per tag

A single processor can return multiple entries. For example, an order that belongs to multiple categories:

```ts
tags: {
  status: ({ data }) => {
    const entries: { group: string }[] = [{ group: data.status }];
    // Also index by payment status
    if (data.paymentStatus) {
      entries.push({ group: `payment-${data.paymentStatus}` });
    }
    return entries;
  },
},
```

### Where tag functions run

Core runs them after each write. React also runs them in the browser, often, to update its lists before the index does, so keep them quick and free of side effects.

A tag function can be `async` when it has to look something up. React can't use its result, so its lists change on their next read. It still calls the function once to find out that it's async, so don't rely on anything in it that only the server has.

## Querying tags (API)

```
GET /core/tag/:entityType/:tagName?group=...&query=...&start=...&end=...&limit=...&lastKey=...
```

| Parameter | Description |
|-----------|-------------|
| `group` | Filter by group value |
| `query` | Match one exact sort value; cannot be combined with `start` or `end` |
| `start` | Sort value range start (inclusive) |
| `end` | Sort value upper bound; the current key encoding excludes an exact matching sort value |
| `limit` | Max results per page |
| `lastKey` | Opaque cursor returned by the previous page |

Results are ordered by tag sort key in descending order. The response contains `entities`, `totalCount`, and `lastKey` when another page is available.

Examples:

```
# All organisations of type "club"
GET /core/tag/organisation/type?group=club

# All organisations created in 2025; use the next boundary as the end value
GET /core/tag/organisation/created?start=2025-01-01&end=2026-01-01

# Organisations in eu-west-1, activated after 2025-01-01
GET /core/tag/organisation/region-activation?group=eu-west-1&start=2025-01-01

# Continue a paginated query
GET /core/tag/organisation/type?group=club&limit=20&lastKey=<cursor>
```

## Querying tags (React)

Use the `useTaggedEntities` hook:

### Filter by group

```ts
// All organisations of type "club"
const { entities, isLoading } = useTaggedEntities(
  Entity.ORGANISATION,
  'type',
  { params: { group: 'club' } },
);
```

### Range query on sort value

```ts
// All organisations created in 2025
const { entities } = useTaggedEntities(
  Entity.ORGANISATION,
  'created',
  { params: { start: '2025-01-01', end: '2026-01-01' } },
);
```

### Group + sort range

```ts
// Organisations in eu-west-1, activated after 2025-01-01
const { entities } = useTaggedEntities(
  Entity.ORGANISATION,
  'region-activation',
  { params: { group: 'eu-west-1', start: '2025-01-01' } },
);
```

### Pagination

```ts
const { entities, lastKey, listMore, isLoading } = useTaggedEntities(
  Entity.ORGANISATION,
  'type',
  { params: { group: 'club' } },
);

// Load more when user scrolls to bottom
if (lastKey) {
  await listMore();
}
```

`listMore()` appends the next page for group, exact-value, and range filters. `refetch()` reloads from the first page. Tag indexing runs asynchronously; React can show matching entities just created by the same client before they reach the index.

## Data layout

| Pattern | Key structure |
|---------|---------------|
| Tag record | `PK = TAG#<entityType>#<tagName>[#group]`, `SK = <sortValue?>#<entityType>#<entityId>` |
| Reverse lookup | By entity for cleanup/updates |
