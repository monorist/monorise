# React SDK

The React SDK (`monorise/react`) provides hooks, actions, and services for building frontend applications with monorise. It features built-in caching, optimistic updates, and type-safe data access.

::: warning
Never point the React SDK directly at the monorise API Gateway. Always proxy through your frontend server using the [edge-auth proxy pattern](/best-practices#always-proxy-api-requests-through-your-server).
:::

## Setup

```ts
import type { Entity, MonoriseEntityConfig } from 'monorise/base';
import Monorise from 'monorise/react';
import { EntityConfig } from '#/monorise';

Monorise.config({
  modals: {},
  entityConfig: EntityConfig as Record<Entity, MonoriseEntityConfig>,
});
```

Import hooks and actions as named exports after configuration:

```ts
import { createEntity, useEntities } from 'monorise/react';
```

## Caching

All data-fetching hooks use a Zustand-based store with an **`isFirstFetched`** pattern:

- On first render, the hook fetches data from the API and sets `isFirstFetched = true`
- On subsequent renders (re-mounts, navigation), the hook returns cached data **instantly** without another API call
- Cache is per-key: entity type, mutual state key, or tag state key
- Cache persists for the entire session (page refresh clears it)
- Use the `forceFetch` option or the `refetch` function to bypass the cache, or `refetchAfterMs` to read again once it's old enough

```ts
// First render: fetches from API
const { entities } = useEntities(Entity.USER);

// Navigate away and come back: returns cached data instantly
const { entities } = useEntities(Entity.USER);
```

Three ways to get fresh data:

```ts
// Option 1: Call refetch() — useful for user-triggered refresh (e.g., pull-to-refresh)
const { entities, refetch } = useEntities(Entity.USER);
refetch();

// Option 2: Pass forceFetch option — useful when you always want fresh data on mount
const { entities } = useEntities(Entity.USER, { limit: 20 }, { forceFetch: true });

// Option 3: Pass refetchAfterMs — as forceFetch, but only when the cached data is at least this old
const { entities } = useEntities(Entity.USER, { limit: 20 }, { refetchAfterMs: 60_000 });
```

Outside a component, `refetchMutuals(byEntityType, entityType, byEntityId)` reads a relationship list again as `useMutuals`' `refetch` does, with the `limit`, `params` and `customUrl` its first page was read with, for example from `useEntityFeed`'s `onConnected`.

The `forceFetch` option works on `useEntities`, `useEntity`, `useEntityByUniqueField`, `useMutuals`, `useMutual` and `useTaggedEntities`. It reads again once each time the component mounts, and again when what the hook reads changes, such as its ID, `params`, `limit` or `customUrl`. Meanwhile the hook keeps showing what was read before, and it stores the answer as `refetch()` does: stale-while-revalidate. Options can be written inline: a new options object with the same values doesn't read again.

### Refetching old data

`refetchAfterMs` works on the same hooks. When a component mounts, or what its hook reads changes, the hook reads again if the cached data was read from the server at least that many milliseconds ago, showing the cached data meanwhile. Without it, a hook reads once and keeps the data until `refetch()`. `forceFetch: true` reads again whatever the age.

- **It isn't a timer.** Nothing is read while the component stays mounted, however old the data gets. For data that must follow changes, use [`useEntityFeed`](/websocket#entity-feed).
- **The age is the data's, not the hook's.** Components reading the same data share it: a read by one, or a `refetch()`, makes it fresh for all, and each applies its own `refetchAfterMs`. So one that stays mounted without the option doesn't stop another from reading again when it mounts.
- **What counts as a read:** for a list, reading its first page, not `listMore()`. For an entity, any copy the server sent: a read, a list it was in, an answer to a write or a live update. Local changes such as `updateLocalEntity` don't count, and nor does a relationship's copy of the entity: the cache can then hold the relationship in the entity's place, with the link's timestamps.
- **A list answers for its rows.** When a list and its rows mount together, only the list is read. An entity the list no longer holds is dropped from the cache if the page read covers its ID; other rows read themselves.
- **If the read fails,** the cached data stays, and a mount tries again once `refetchAfterMs` has passed since. `refetch()` still reads at once. Don't pass `0`, or `forceFetch`, to a component that gets unmounted while its own data loads: each load mounts it again, so it reads without end.
- **A list is read again as `refetch()` does.** So `useMutuals` and `useTaggedEntities` go back to page one, and `useEntities` drops [entities deleted elsewhere](#deleted-entities).

### Deleted entities

- **Deleted by another client:** when `useEntities` reads its list again (`refetch()`, `forceFetch` or `refetchAfterMs`), entities the server no longer lists leave the cache. A page answers only for the IDs it covers, newest first, so an entity further down goes once a read reaches it. Entities never read from the server, such as those made with `updateLocalEntity`, stay, and so does one created in the last 30 seconds, which the list may not show yet. A list read through `customUrl` drops nothing. A component showing a dropped entity with `useEntity` then gets `undefined`, not necessarily with an `error`.
- **A refetch gets its own answer.** Made while the list's next page, a range or another list read of the type is loading, it waits for that, then reads page one.
- **Just deleted**, by this client, in a live event or found gone as above: for 30 seconds, lists, searches and unique lookups that still return the entity don't bring it back, unless it was created again.

### Newer copies win

Lists, unique lookups and even entity fetches can read a copy of an entity that lags its latest change. Tag lists and unique lookups read indexes that update a moment after each write, and a fetch straight after a save can read the copy from before it. So the client remembers the newest copy of each entity it got from the server, from a write or a create, `getEntity`, an entity list, a tag list, a unique lookup, a search, a live update, or a relationship whose `dataUpdatedAt` says which version of the entity its `data` is, and an older copy never replaces it. A response from a `customUrl` may have any shape, so it isn't remembered, but it still gives way to a newer copy:

- `getEntity` and `useEntity`, forced fetches and fetches through a `customUrl` included, return and cache the newer copy.
- `useTaggedEntities` shows the newer copy, and so does `useEntityByUniqueField`, through a `customUrl` too.
- `useEntities`, its `listMore` and its search results keep the newer of a listed copy and the one cached, and live updates from `useEntityFeed` and `useEntitySocket`, and `useEntitySocket`'s own list reads, do the same. Through a `customUrl`, a list keeps a copy already cached, as its rows may be partial.
- `useMutuals` items take the newer copy's `data` when it's newer than the item's: as of its `dataUpdatedAt`, or for an item without one, its `updatedAt`. They keep their own relationship fields, and their `updatedAt` doesn't go back.
- A relationship read by `useMutuals`, `useMutual` or `getMutual`, or a live update from `useMutualSocket` or `useEntityFeed`, replaces the cached entity with its copy when that's newer, and leaves a newer cached copy alone. A live update changes only an entity already cached.
- A relationship written before Core stored `dataUpdatedAt` doesn't have it until its copy is next written. It isn't remembered as a copy, and a live update for it doesn't change the cached entity, as before.

Local changes (`updateLocalEntity`, `upsertLocalMutual` and the like) aren't server copies, and they don't count as versions either. A local copy keeps the `createdAt` and `updatedAt` of the copy it replaced, so the next server copy read after it replaces it, even one whose `updatedAt` is a moment before your local change. The exception is a read older than the server copy the local change was made on: it brings nothing newer, so the local change stays. A local entity with no copy before it has an empty `updatedAt`. An upserted local relationship keeps its link's ID and timestamps.

A remembered copy counts only while the store still holds the entity. If your app clears the store itself, on sign-out for example, or removes an entity from it, the copies from before are forgotten rather than shown again.

## Server rendering

By default the hooks fetch in the browser, so the server's HTML has no data in it: visitors first see an empty page, and link previews and search engines may see nothing else. To send the page with its data, read it on the server and hand it to the hooks. This works the same in Next.js, React Router and any other framework that renders React on the server.

1. **Read** with `createServerReader`, from `monorise/react/server`. It calls your [proxy](/proxy) directly, so the visitor's session and your rules decide what it can read, as they do for the browser.
2. **Render** inside `ServerDataProvider`, with the reader's `serverData()`. The hooks under it have the data on their first render and don't fetch it again.

Export the proxy from a file of its own, so that both its route and your pages can import it:

```ts
// lib/proxy.ts
export const proxy = createProxyHandler({ /* config, authenticate, rules… */ });
```

Configure Monorise at the top of a client file, not in an effect, as `Monorise.config()` empties the cache. Pages import the provider from it:

```tsx
// lib/monorise-client.tsx
'use client'; // for Next.js; other frameworks ignore it

import type { Entity, MonoriseEntityConfig } from 'monorise/base';
import Monorise, { ServerDataProvider } from 'monorise/react';
import { EntityConfig } from '#/monorise';

Monorise.config({
  entityConfig: EntityConfig as Record<Entity, MonoriseEntityConfig>,
});

export { ServerDataProvider };
```

### Next.js (App Router)

```tsx
// app/teams/[id]/page.tsx
import { cache } from 'react';
import { headers } from 'next/headers';
import { createServerReader } from 'monorise/react/server';

// Read once for both the metadata and the page.
const loadTeam = cache(async (id: string) => {
  const reader = createServerReader({
    proxy,
    headers: await headers(),
    timeoutMs: 1000,
  });
  const [{ data: team }] = await Promise.all([
    reader.getEntity(Entity.TEAM, id),
    reader.listMutuals(Entity.TEAM, Entity.USER, id, { limit: 20 }),
  ]);
  return { team, serverData: reader.serverData() };
});

export const generateMetadata = async ({ params }) => {
  const { team } = await loadTeam((await params).id);
  return { title: team?.data.name };
};

export default async function Page({ params }) {
  const { id } = await params;
  const { serverData } = await loadTeam(id);
  return (
    <ServerDataProvider data={serverData}>
      <TeamPage id={id} /> {/* a client component with useEntity and useMutuals */}
    </ServerDataProvider>
  );
}
```

### React Router

```tsx
// app/routes/team.tsx
import { createServerReader } from 'monorise/react/server';

export const loader = async ({ request, params }) => {
  const reader = createServerReader({
    proxy,
    headers: request.headers,
    url: request.url,
    timeoutMs: 1000,
  });
  const [{ data: team }] = await Promise.all([
    reader.getEntity(Entity.TEAM, params.id),
    reader.listMutuals(Entity.TEAM, Entity.USER, params.id, { limit: 20 }),
  ]);
  return { title: team?.data.name, serverData: reader.serverData() };
};

export const meta = ({ data }) => [{ title: data?.title }];

export default function Page({ loaderData, params }) {
  return (
    <ServerDataProvider data={loaderData.serverData}>
      <TeamPage id={params.id} />
    </ServerDataProvider>
  );
}
```

React Router also calls the `loader`, and waits for it, on each navigation to the page within the app. To navigate at once and let the hooks read instead, add a `clientLoader` that skips it. Such a navigation then has no `loaderData.title`, so give `meta` a title to fall back to:

```tsx
export const clientLoader = async () => ({ title: 'Team', serverData: undefined });
```

Elsewhere, such as in `getServerSideProps`, return `serverData()` as a prop: it's plain JSON.

### Reads

Each read takes the arguments of the hook it fills, and resolves with `{ data }`, or with `{ error }` when it's refused, not found or fails; it doesn't throw. A failed read is left out of `serverData()`, and its hook fetches in the browser as usual.

| Reader | Fills |
|---|---|
| `getEntity(type, id, { latest? })` | `useEntity` |
| `getEntityByUniqueField(type, field, value, { latest? })` | `useEntityByUniqueField` |
| `listEntities(type, { limit?, all?, skRange? })` | `useEntities` |
| `getMutual(byType, type, byId, id)` | `useMutual` |
| `listMutuals(byType, type, byId, { limit?, params?, noData? }, chainEntityQuery?)` | `useMutuals` |
| `listTaggedEntities(type, tagName, { params })` | `useTaggedEntities` |

- **Make a reader for each request.** It holds what that visitor may see, so never keep one in a module.
- **Everything read is sent to the browser**, as it would be if the hook had fetched it. Use a narrow [API key policy](/api-keys) or a custom route for fields visitors mustn't see.
- **Never let a shared cache keep these pages.** Their HTML holds one visitor's data, so a CDN that kept it would show it to the next. Send `Cache-Control: private, no-store`, and set no `s-maxage`, unless everything on the page is the same for everyone. Next.js does this for a page that calls `headers()`.
- **`url` tells your proxy where the page is.** `authenticate`, `caller` and rules see a request at that host and protocol, and with the visitor's headers. Without `url`, as in Next.js, they come from the `host` and `x-forwarded-proto` headers.
- **Give a tag list the same `params`, in the same order,** as its hook: they are the list's cache key.
- **The cache still wins.** When a visitor navigates to a page in the browser, a list already loaded stays as it is, as when a hook mounts again, and a cached entity is replaced only by a newer copy. Add `forceFetch: true` to a hook to read again on mount, showing the server's data meanwhile. For `refetchAfterMs`, the data's age starts when the server read it, so a page cached for an hour counts as an hour old.
- **Set `timeoutMs`,** or a slow Core holds up the whole page. It limits each read, including the reads your proxy's rules make. A read that takes longer gives a `TIMEOUT` error, and its hook fetches in the browser. Reads made together with `Promise.all` wait together; reads made one after another add up.
- **Cookies aren't passed on.** If your `authenticate` renews a session by answering with `Set-Cookie`, do that in the loader or middleware too.
- **Providers can be nested,** as when a layout and its page both read. If both read the same list, the outer one's is shown to both, so read it in one place, with the larger limit.
- **A `handle` of your own** around the proxy's is given as `{ ...proxy, handle }`.

### What the server can't know

The first render in the browser must match the server's HTML, or React throws the HTML away and renders again:

- **The visitor's date and time zone.** "Tomorrow" on the server may be another day in the browser. Render a fixed date first, such as `27 Dec 2026` in the event's own time zone, and switch to a relative one in an effect.
- **Who the visitor is, if only the browser finds out.** A page that shows a loading state until its session is read shows it in the HTML too. Have the loader say whether there is a session cookie, and render the signed-out page straight away when there isn't.

## Optimistic updates

Monorise provides `*Local*` functions that update the UI immediately before the server responds. This makes the app feel instant.

```ts
// Server action — waits for response
await createEntity(Entity.USER, { name: 'Alice' });

// Optimistic — updates UI immediately, no server call.
// Merged into the entity's data: other fields stay. To clear a field,
// give it as undefined.
updateLocalEntity(Entity.USER, userId, { name: 'Alice (edited)' });
```

Optimistic functions use [Immer](https://immerjs.github.io/immer/) for immutable state updates and update both sides of mutual relationships automatically.

---

## Hooks

All data-fetching hooks accept an optional `opts` parameter (`CommonOptions`) and return a consistent set of properties:

### Common options

```ts
{
  forceFetch?: boolean;       // read again on each mount, showing the cache meanwhile
  refetchAfterMs?: number;    // the same, but only if the cached data is at least this old
  isInterruptive?: boolean;   // show interruptive loading indicator
  limit?: number;             // max results per page (default: 20)
  customUrl?: string;         // override the default API URL
  stateKey?: string;          // custom store state key
  feedback?: {
    success?: string;         // toast message on success
    failure?: string;         // toast message on failure
    loading?: string;         // toast message while loading
  };
}
```

### Common return properties

Every data-fetching hook returns at least:

| Property | Type | Description |
|----------|------|-------------|
| `isLoading` | `boolean` | Whether a request is in flight |
| `isFirstFetched` | `boolean` | Whether data has been fetched at least once |
| `error` | `ApplicationRequestError \| undefined` | Error from the last request: the server's `code` and `message`, its `status`, its `details` when it sent them, and the whole body as `data` |
| `requestKey` | `string` | Unique key for this request (useful with `useLoadStore`/`useErrorStore`) |
| `refetch` | `() => Promise<...>` | Force a fresh fetch from the API. `useEntityByUniqueField`'s also takes `{ latest: true }` |

List hooks additionally return:

| Property | Type | Description |
|----------|------|-------------|
| `lastKey` | `string \| undefined` | Pagination cursor — present when more data is available |
| `listMore` | `() => void` | Load next page of results |

### `useEntities`

Fetch a list of entities with search and pagination.

```ts
const {
  entities,        // CreatedEntity<T>[]
  entitiesMap,     // Map<string, CreatedEntity<T>>
  isLoading,
  isFirstFetched,
  error,
  searchField,     // { value: string, onChange: (e) => void }
  lastKey,
  listMore,
  refetch,
  requestKey,
} = useEntities(Entity.USER, { limit: 100 }, opts?);
```

The second argument accepts `{ limit?, all?, skRange? }`. The `limit` controls how many entities are fetched per page (default: 20). `listMore` respects the same limit. With `skRange: { start, end }`, the hook lists the entities whose IDs fall in that range, and other entities stay cached for `useEntity` and other lists. A listing merges into the cache, so entities fetched or written while it was in flight stay.

```ts
// Fetch all entities (no limit)
const { entities } = useEntities(Entity.USER, { all: true });

// Fetch with custom page size
const { entities, listMore } = useEntities(Entity.USER, { limit: 50 });
```

The `searchField` helper can be bound directly to an input:

```tsx
<input {...searchField} placeholder="Search users..." />
```

While the field has a query, `entities` holds the search results instead of the list. A search is sent once typing pauses (`searchInterval`, default 700ms), and only the latest query's results are shown, whatever order responses arrive in.

Which entities match is always the server's answer. Between searches, results follow what the client writes only for entities already in them: an edited result shows its new data (also over a WebSocket), and a deleted one is removed. A new entity, or one that now matches, shows up on the next search.

For entities that use [`search`](/concepts/entities#search):

- A query needs a word of two or more letters. Until it has one, no request is sent and `entities` stays the list.
- The index is updated a moment after each write, so a search right after an edit can return an older copy than the client holds. The newer copy is kept, in the results and the cache.

### `useEntity`

Fetch a single entity by ID.

```ts
const {
  entity,          // CreatedEntity<T> | undefined
  isLoading,
  isFirstFetched,
  error,
  refetch,
  requestKey,
} = useEntity(Entity.USER, userId, opts?);
```

A read can lag a write by a moment. When the answer must include writes this client hasn't seen, pass `latest: true`. Cases include checking whether a create or update whose response was lost went through, or reading what another user saved after a `409`. `getEntity` with `latest` always reads from the server, skipping the cache, unless you pass `forceFetch: false`:

```ts
const { data } = await getEntity(Entity.ORDER, orderId, { latest: true });
```

On `useEntity`, `latest` sets how the read is made but doesn't force one: add `forceFetch: true` to read again on mount.

`latest` makes Core read strongly consistently, which costs twice the read capacity, so use it only for reads like these. With `customUrl`, the flag is sent to that endpoint as `?latest=true`, for it to honor or ignore.

### `useEntityByUniqueField`

Fetch an entity by a unique field value (e.g., email).

```ts
const {
  entity,          // CreatedEntity<T> | undefined
  isLoading,
  isFirstFetched,
  error,
  refetch,
  requestKey,
} = useEntityByUniqueField(Entity.USER, 'email', 'alice@example.com', opts?);
```

`entity` follows the entity after it's looked up: edits, adjustments, transactions and live updates show, as in `useEntity`. Once the entity is deleted, or changes the field to another value, `entity` is `undefined` and the hook asks Core again.

A lookup by unique field reads the unique value's copy of the entity, which Core updates a moment after each write, so a lookup right after a change can return the copy from before it. To read the latest write, call `refetch({ latest: true })`, for example after changing the entity, or pass `latest: true` with `forceFetch: true`. Core then reads the entity itself, strongly consistently. As on `useEntity`, `latest` alone sets how the hook reads but doesn't force a read: with the entity cached, it shows the cached copy. Outside a component, `getEntityByUniqueField(entityType, field, value, { latest: true })` does the same and keeps the answer in the cache.

### `useMutuals`

Fetch entities related to a given entity via mutual relationships.

```ts
const {
  mutuals,         // Mutual<B, T>[]
  mutualsMap,      // Map<string, Mutual<B, T>>
  isLoading,
  isFirstFetched,
  error,
  lastKey,
  listMore,
  refetch,
  requestKey,
} = useMutuals(Entity.TENANT, Entity.ORGANISATION, tenantId, opts?);
```

`refetch()` and `forceFetch` read the list again from its first page and replace it, so a relationship removed elsewhere drops out. `listMore()` adds the next page. A refresh shows page one only, so pages loaded with `listMore()` before it are dropped. A refresh made while `listMore()`, or another read of the list such as `useMutualSocket`'s, is loading waits for it, then reads page one.

Reading a relationship on its own, with [`useMutual`](#usemutual) or `getMutual`, in the browser or on the [server](#server-rendering), doesn't add it to the list: it's kept beside it. Writes such as `createMutual`, `editMutual` and `upsertLocalMutual`, and live updates, still put the relationship in the list, even one beyond the pages read.

To include writes this client hasn't seen, pass [`latest: true`](#useentity) to `useMutuals`, `useMutual` or `getMutual`. The links are then the latest. The entity data in each is still a copy, which can lag the entity by a moment.

A read straight after a change can lag it. So for 30 seconds, a relationship this client added keeps showing, and one it removed stays out, even when a refetch doesn't reflect the change yet. This covers `createMutual`, `deleteMutual`, a transaction's mutual operations, `createEntity` with a relationship field, `deleteEntity`, and the local mutual actions. Once the server's list shows the change, a later refetch follows the server again.

A relationship added only in the browser (`createLocalMutual`, `upsertLocalMutual`) and never on the server is kept for those 30 seconds too. After that, a refresh shows what the server has, so it drops out.

Each `mutual` object contains:

```ts
{
  entityId: string;        // the related entity's ID
  entityType: Entity;      // the related entity's type
  byEntityId: string;      // the source entity's ID
  byEntityType: Entity;    // the source entity's type
  mutualId: string;
  data: EntitySchemaMap[T]; // the related entity's data (strongly typed)
  mutualData: Record<string, any>; // relationship-specific data
  createdAt: string;
  updatedAt: string;
  mutualUpdatedAt: string;
  dataUpdatedAt?: string;
}
```

Timestamps on a mutual:

- `dataUpdatedAt` is the version of `data`: the related entity's `updatedAt` when its data was copied. Compare it with an entity's `updatedAt` to tell which copy is newer. A relationship written before Core stored it doesn't have it until its copy is next written.
- `updatedAt` follows `data`. A change to the related entity sets it to that entity's `updatedAt`. Creating the relationship sets it to the time the link was made, which is usually later than the entity's last change. So it isn't always the entity's version: use `dataUpdatedAt` for that.
- `mutualUpdatedAt` is the version of `mutualData`. Changing the relationship sets it, and leaves `updatedAt` and `dataUpdatedAt` as they are.

### `useMutual`

Fetch a single mutual relationship.

```ts
const {
  mutual,          // Mutual<B, T> | undefined
  isLoading,
  error,
  refetch,
  requestKey,
} = useMutual(Entity.TENANT, Entity.ORGANISATION, tenantId, organisationId, opts?);
```

When the list `useMutuals` fills for the same pair holds the relationship, `useMutual` shows it from there, with no request of its own unless `forceFetch` or `refetchAfterMs` asks for one. Otherwise it reads the relationship on its own and keeps it beside the list, where `useMutuals` doesn't show it. Its read time for `refetchAfterMs` is then its own: reading the list doesn't count.

While a `useMutual` is mounted, a refresh of the list's first page doesn't take its relationship away, even one that has moved to a later page. As with a cached entity, it shows what it read until it reads again, with `refetch()`, or with `refetchAfterMs` when mounted again. It goes once the server shows it's gone: a refresh reads the whole list (there's no `lastKey`) and it isn't there, or the relationship or its entity was deleted, by this client or a live update. One kept on its own also goes when a read of it answers `404`. One shown from the list stays then, as the list does. A list read with `params` or `customUrl` is stored under the same key, so its first page with no `lastKey` counts as the whole list. Once no `useMutual` shows it, the next refresh of the list's first page drops it, as it drops pages loaded with `listMore()`, so a `useMutual` mounted after that reads it again.

### `useTaggedEntities`

Fetch entities by tag using a group, exact sort-value query, or sort range filter. Supply at least one filter in `params`. While any value in `params` is `undefined`, such as a group from data that hasn't loaded yet, the hook waits instead of fetching.

`refetch()` and `forceFetch: true` reload the first page and reset pagination. `listMore()` appends the next page if there is a cursor. Matching entities created by the same client can also appear immediately while the tag index catches up.

```ts
const {
  entities,        // CreatedEntity<T>[]
  entitiesMap,     // Map<string, CreatedEntity<T>>
  isLoading,
  isFirstFetched,
  error,
  lastKey,
  listMore,
  refetch,
  requestKey,
} = useTaggedEntities(Entity.ORGANISATION, 'type', {
  ...opts?,
  params: { group: 'club' },
});
```

### `useEntityState`

Access raw entity store state for a given entity type.

```ts
const entityState = useEntityState(Entity.USER);
```

### Mutation hooks

Mutation hooks bind the entity or mutual identity at render time and expose the mutation together with its reactive request state:

```tsx
const {
  mutate: editGame,
  isLoading,
  error,
  clearError,
  requestKey,
} = useEditEntity(Entity.GAME, gameId);

const result = await editGame({ status: 'completed' });
```

Every mutation hook returns:

| Property | Type | Description |
|----------|------|-------------|
| `mutate` | `(...args) => Promise<{ data } \| { error }>` | Runs the corresponding mutation action. `error` is a `RequestError`: an `Error` with the server's `status`, `code`, `details` and `data` when it answered, e.g. `409`, `'UNIQUE_VALUE_EXISTS'` and `{ field: 'email' }`. |
| `isLoading` | `boolean` | Whether a matching mutation is in flight. |
| `error` | `ApplicationRequestError \| undefined` | Normalized error from the last matching mutation: the server's `code` and `message` (e.g. `'UNIQUE_VALUE_EXISTS'`), its `status`, its `details` when it sent them, and the whole body as `data`. A later success clears it. |
| `clearError` | `() => void` | Explicitly clears the stored error. It does not cancel a request or change cached data. |
| `requestKey` | `string` | Stable key used to observe this logical mutation. |

A taken unique value names its field in `details`, so a form can mark it without reading the message:

```ts
const { mutate: createUser } = useCreateEntity(Entity.USER);

const { error } = await createUser({ name, email });
if (error?.code === 'UNIQUE_VALUE_EXISTS' && error.details?.field === 'email') {
  setFieldError('email', 'That email is already in use');
}
```

The state is shared by logical target, not local to one component. Calling the existing action function, another instance of the same hook, or an `executeTransaction` operation for that target updates the same `isLoading` and `error` state. A hook given its own `requestKey` reports that key's state instead, so two hooks for one record (a rename and an archive, say) keep separate errors. That key is also the request's key for deduplication: a call made while another with the same key is in flight shares its request and its answer, so give each submission its own key (with a submission ID, say) when concurrent calls must each be sent. The stable key still reports every call's state, whatever its key.

Entity mutation hooks:

| Hook | `mutate` arguments |
|------|--------------------|
| `useCreateEntity(entityType, opts?)` | `(data, opts?)` |
| `useUpsertEntity(entityType, id, opts?)` | `(data, opts?)` |
| `useEditEntity(entityType, id, opts?)` | `(data, opts?)` |
| `useAdjustEntity(entityType, id, opts?)` | `(adjustments, opts?)` |
| `useDeleteEntity(entityType, id, opts?)` | `(opts?)` |

Mutual mutation hooks:

| Hook | `mutate` arguments |
|------|--------------------|
| `useCreateMutual(byType, entityType, byId, entityId, opts?)` | `(payload?, opts?)` |
| `useEditMutual(byType, entityType, byId, entityId, opts?)` | `(payload?, opts?)` |
| `useDeleteMutual(byType, entityType, byId, entityId, opts?)` | `(opts?)` |

Hook-level options are defaults. Options passed to `mutate` override them, while `feedback` fields are merged:

```tsx
const { mutate: createEvent, isLoading } = useCreateEntity(
  Entity.GAME_EVENT,
  { isInterruptive: false },
);

await createEvent(event, {
  feedback: { success: 'Event recorded' },
});
```

Writes are sent separately by default, even when two concurrent calls have the same mutation target. This prevents non-idempotent creates, adjustments, and other writes from being silently dropped. Pass the same explicit `requestKey` when deduplication is intentional, such as sharing the in-flight result of a double-click:

```tsx
const { mutate: createUser } = useCreateEntity(Entity.USER, {
  requestKey: `create-user/${submissionId}`,
});
```

An explicit key is also used for HTTP deduplication, and the hook reports that key's state, as above.

`createMutual` hook state is target-specific. If you manually observe it with `getMutualRequestKey`, include the target ID: `getMutualRequestKey('create', byType, entityType, byId, entityId)`. The previous four-argument key remains active for backwards compatibility, but it observes every create from that source rather than one target.

Transactions have the same interface. Operations can be bound when the hook is created:

```tsx
import { transactional as tx, useExecuteTransaction } from 'monorise/react';

const transaction = useExecuteTransaction([
  tx.createEntity(Entity.GAME_EVENT, event),
  tx.updateEntity(Entity.GAME, gameId, gameUpdate),
]);

await transaction.mutate();
```

Or given to `mutate`, so a handler can build them from what it was just given:

```tsx
const transaction = useExecuteTransaction();

const onSubmit = async ({ productId, quantity }: OrderForm) => {
  await transaction.mutate(
    [
      tx.createEntity(Entity.ORDER, { productId, quantity }),
      tx.adjustEntity(Entity.PRODUCT, productId, { stock: -quantity }),
    ],
    { feedback: { success: 'Order placed' } },
  );
};
```

`mutate(opts)` still sends the operations given to the hook. Either way, while a call runs, `transaction.isLoading` is true, its failure shows in `transaction.error`, and each contained operation also activates its matching entity or mutual mutation hook. A hook created without operations keys its state by a key of its own (`transaction.requestKey`), so two such hooks don't share it, and an error stored under that key is dropped when the hook unmounts, as is one from a call that fails after. The same operations make the same request, so a retry that builds them again sends the same transaction.

### Utility hooks

| Hook | Purpose |
|------|---------|
| `useConfig` | Access entity configuration |
| `useLoadStore(requestKey)` | Loading state for a specific request |
| `useErrorStore(requestKey)` | Error state for a specific request |
| `useModalStore` | Modal open/close state |

---

## Actions

### Entity actions

| Action | Description |
|--------|-------------|
| `createEntity(entityType, data, opts?)` | Create entity on server. Returns `{ data }` or `{ error }`. |
| `editEntity(entityType, id, data, opts?)` | Partial update entity (sets fields to exact values). For incrementing/decrementing numbers, use [`adjustEntity`](#adjustentity) instead. Returns `{ data }` or `{ error }`. |
| `adjustEntity(entityType, id, adjustments, opts?)` | Safely increment/decrement numeric fields. Returns `{ data }` or `{ error }`. |
| `upsertEntity(entityType, id, data, opts?)` | Insert or full replace. Returns `{ data }` or `{ error }`. |
| `deleteEntity(entityType, id, opts?)` | Delete entity. Returns `{ data }` or `{ error }`. |
| `getEntity(entityType, id, opts?)` | Fetch single entity (non-hook). Takes [`latest`](#useentity). |
| `getEntityByUniqueField(entityType, field, value, opts?)` | Fetch an entity by unique field (non-hook), into the cache. Takes [`latest`](#useentitybyuniquefield). |
| `listMoreEntities(entityType, opts?)` | Load next page of entities. |

### `editEntity`

Partially update an entity by setting fields to exact values.

```ts
import { editEntity } from 'monorise/react';

await editEntity(Entity.USER, userId, {
  name: 'Alice Smith',
  role: 'admin',
});
```

Only the fields you pass are updated — other fields remain unchanged. The updated entity propagates to mutual and tag stores automatically.

::: tip
If you need to increment or decrement a numeric field (e.g., a counter or running total), use [`adjustEntity`](#adjustentity) instead. `editEntity` sets the field to the value you provide, which can cause data loss if multiple updates happen concurrently.
:::

**Conditional updates**: Use `$condition` to enforce a precondition defined in `updateConditions`:

```ts
// Entity config
const config = createEntityConfig({
  name: 'post',
  baseSchema,
  updateConditions: {
    publish: { status: { $eq: 'draft' } },
    archive: (data) => ({ status: { $ne: 'archived' } }),
  },
});

// Only publishes if current status is 'draft'
await editEntity(Entity.POST, postId, {
  status: 'published',
  $condition: 'publish',
});
```

`$condition` is always **optional** for `editEntity` — omitting it performs an unconditioned update (current behavior). If the condition is not met, the API returns a 409 Conflict error.

A condition declared with `args` takes values from the client. Send `{ name, args }` instead of the bare name ([Conditions that take args](/concepts/entities#conditions-that-take-args)):

```ts
await editEntity(Entity.EVENT, eventId, {
  capacity: 20,
  $condition: { name: 'withinCapacity', args: { max: 20 } },
});
```

::: warning
`editEntity` also supports a legacy `$where` key that takes raw condition operators directly (e.g. `{ $where: { status: { $eq: 'draft' } } }`). It's deprecated and **disabled by default** — raw operators let a client probe field existence or values via the response status, which `$condition` is designed to prevent. Only enable it per-entity via `allowLegacyWhere: true` in that entity's config if you trust the caller.
:::

### `adjustEntity`

Safely increment or decrement numeric fields on an entity. Unlike `editEntity` which sets a field to a specific value, `adjustEntity` adds or subtracts a delta — meaning multiple concurrent adjustments never overwrite each other.

**Why not `editEntity`?** Imagine two requests try to increment a counter from 100 at the same time:
- With `editEntity`: both read 100, both write 101. You lose one increment.
- With `adjustEntity`: both send "+1". The result is 102. No data loss.

Use `adjustEntity` for counters, running totals, scores, or any field that multiple sources update concurrently.

```ts
import { adjustEntity } from 'monorise/react';

// Increment sales by $50.00 and count by 1
await adjustEntity(Entity.MONTHLY_SUMMARY, summaryId, {
  totalSales: 5000,
  count: 1,
});

// Decrement (use negative values)
await adjustEntity(Entity.MONTHLY_SUMMARY, summaryId, {
  totalRefunds: -2000,
});
```

**Type safety**: Only accepts numeric fields from the entity schema. Passing a string field results in a TypeScript error.

**Schema**: Core checks an adjustment against the entity's schema. A field the schema doesn't declare, one that isn't a number, or a fraction of a `.int()` field is refused with `400 INVALID_ADJUSTMENT`. An adjustment that would take a field past its `.min()` or `.max()` (or `.positive()`, `.nonnegative()` and so on) is refused with `409`, checked in the same atomic write. Only the limit an adjustment moves towards counts, so a value already outside its limits can be brought back. For a union, the result must be within one of its number types, wherever the value was before. `.int()` is checked on the adjustment, not on the value already stored. Other rules, such as `.multipleOf()`, `.refine()` and `finalSchema`, aren't checked.

**No optimistic update**: Unlike `editEntity`, the local cache is only updated after the server confirms success. This is because adjustments may fail (condition violations) or produce different results than expected (concurrent adjustments). When the server refuses an adjustment with a `409`, `adjustEntity` reads the entity again with `latest: true`, so the cache holds the value that made it fail, not a copy from before the write that changed it.

**Conditions**: Define `adjustmentConditions` in your entity config to enforce preconditions on adjustments. When defined, the `condition` option is **required** — you must specify which condition to apply.

Each condition is either a static check or a function that receives the entity's current data and the adjustment deltas:

```ts
const config = createEntityConfig({
  name: 'wallet',
  baseSchema: z.object({
    balance: z.number(),
    minBalance: z.number(),
  }).partial(),
  adjustmentConditions: {
    // Dynamic: uses entity data + adjustment deltas
    withdraw: (data, adjustments) => ({
      balance: { $gte: (data.minBalance ?? 0) + Math.abs(adjustments.balance ?? 0) },
    }),
    // Ensures post-deposit balance doesn't exceed cap
    deposit: (data, adjustments) => ({
      balance: { $lte: 1000000 - (adjustments.balance ?? 0) },
    }),
  },
});
```

Pass the condition name when calling `adjustEntity`:

```ts
// This succeeds (balance: 100, withdraw checks balance >= 0 + 30 = 30 → 100 >= 30 ✓)
await adjustEntity(Entity.WALLET, id, { balance: -30 }, { condition: 'withdraw' });

// This fails (balance: 70, withdraw checks balance >= 0 + 80 = 80 → 70 < 80 ✗)
const { error } = await adjustEntity(Entity.WALLET, id, { balance: -80 }, {
  condition: 'withdraw',
});
if (error) {
  // entity is automatically refetched with latest state
  // show "Insufficient balance" to user
}
```

Conditions are resolved **server-side** — the client only sends the condition name, never raw operators. This prevents clients from bypassing or modifying the condition logic.

A condition declared with `args` also takes values, checked against its schema before it runs ([Conditions that take args](/concepts/entities#conditions-that-take-args)):

```ts
await adjustEntity(Entity.EVENT, eventId, { seatsTaken: 1 }, {
  condition: { name: 'takeSeat', args: { version } },
});
```

Supported operators in conditions: `$eq`, `$ne`, `$gt`, `$lt`, `$gte`, `$lte`, `$exists`, `$beginsWith`.

Conditions are enforced at the database level via DynamoDB ConditionExpressions — they cannot be bypassed by the frontend.

**Event publishing**: Publishes `ENTITY_UPDATED` event, so tag and replication processors keep denormalized data in sync — same as `editEntity`.

### `transaction`

Execute multiple entity operations atomically — all succeed or all fail. Uses DynamoDB `TransactWriteItems` under the hood.

```ts
import { coreService, transactional } from 'monorise/react';

await coreService.transaction([
  transactional.createEntity(Entity.ORDER, { customerId: '...', total: 5000 }),
  transactional.adjustEntity(Entity.WALLET, walletId, { balance: -5000 }, { condition: 'withdraw' }),
]);
```

The `transactional` builder provides autocomplete-friendly, type-safe operation constructors. You can alias it for brevity:

```ts
const tx = transactional;

await coreService.transaction([
  tx.createEntity(Entity.ORDER, { customerId: '...', total: 5000 }),
  tx.adjustEntity(Entity.WALLET, walletId, { balance: -5000 }, { condition: 'withdraw' }),
  tx.updateEntity(Entity.POST, postId, { status: 'published', $condition: 'publish' }),
  tx.deleteEntity(Entity.PRODUCT, productId),
]);
```

**Supported operations:**

| Operation | Description |
|-----------|-------------|
| `createEntity` | Create a new entity (with unique field enforcement) |
| `updateEntity` | Partial update (no unique field changes allowed in transactions) |
| `adjustEntity` | Atomic numeric increment/decrement (with condition support) |
| `deleteEntity` | Delete an entity |
| `createMutual` | Link two entities, with mutual data validated against the pair's `mutualDataSchema` |
| `updateMutual` | Patch a link's mutual data, validated the same way as the standalone `editMutual` |
| `deleteMutual` | Unlink two entities |

**Conditions**: `adjustEntity` and `updateEntity` support the `condition` field, referencing `adjustmentConditions` or `updateConditions` defined in the entity config. `tx.updateEntity` takes it as `$condition` in the payload, and `tx.adjustEntity` in its options, since every key among the amounts is a number. Either takes the name, or `{ name, args }` for a condition that declares args:

```ts
tx.adjustEntity(Entity.EVENT, eventId, { seatsTaken: 1 }, {
  condition: { name: 'takeSeat', args: { version } },
});
```

**Mutuals in a transaction**: `createMutual`, `updateMutual` and `deleteMutual` take the same arguments, in the same order, as the standalone `createMutual`, `editMutual` and `deleteMutual` ([Mutual actions](#mutual-actions)). They let a link change commit together with an entity change — for example, removing a member while keeping a counter that must never drop below one:

```ts
import { executeTransaction, transactional as tx } from 'monorise/react';

// adjustmentConditions: { leave: { memberCount: { $gte: 2 } } }
await executeTransaction([
  tx.adjustEntity(Entity.TEAM, teamId, { memberCount: -1 }, { condition: 'leave' }),
  tx.deleteMutual(Entity.USER, Entity.TEAM, userId, teamId),
]);
```

If the condition fails, the link is kept and the counter is untouched. A transactional mutual runs the same validation and writes the same records as the standalone call, including an `asEntity` projection, whose `afterCreateEntityHook` runs once the transaction commits.

A mutual entry in the result carries the same fields the standalone call returns. For `updateMutual` that is the stored `mutualData`, read back after the commit. When the same transaction also updated or adjusted the link's target entity, the entry's `data` is that entity's committed data, whatever the operation order.

**Cache**: `executeTransaction` updates the store exactly as the standalone `createMutual`, `editMutual` and `deleteMutual` do:

- both sides of the link (`useMutuals(by, entity, byId)` and `useMutuals(entity, by, entityId)`), and so `useMutual` for the pair, which reads the same list;
- a list that was never fetched is created but not marked fetched, so its first `useMutuals` mount still loads it;
- lists keyed with a chain query are not touched, as with the standalone calls;
- if an `updateMutual`'s post-commit read failed, its entry carries no stored values and the cache is left as it was;
- while the call is pending, each mutual operation drives the same loading key as its standalone call (`getMutualRequestKey('create' | 'update' | 'delete', …)`), and a failure is recorded on those keys too.

Each transaction call gets a unique request key by default, including when its operations have the same shape as an in-flight transaction. Transactions contain non-idempotent writes, so implicitly de-duplicating them could report success without sending the later write. Pass the same `opts.requestKey` explicitly when you intentionally want multiple calls to share one in-flight request. A `createMutual`'s target id remains in the descriptive part of generated keys.

For reactive transaction state, use [`useExecuteTransaction`](#mutation-hooks). The hook observes a stable transaction key while each HTTP call remains unique by default.

**DynamoDB limits**: Maximum 100 items per transaction. Each `createEntity` uses 2+ items (main record + list index + unique fields). `createMutual`, `updateMutual` and `deleteMutual` use 3 items each (plus the projection's items for an `asEntity` mutual). `deleteEntity` uses 1 item plus one per unique value the entity holds. Other operations use 1 item each. A transaction can't touch the same record twice, so one link can only be created, updated or deleted once per transaction, and an entity can't be deleted in the transaction that creates another with one of its unique values (`400 TRANSACTION_VALIDATION_ERROR`): make the delete a separate call first. A `createMutual` reads both entities before the commit, so it can't link to an entity created in the same transaction.

**Atomicity**: If any operation fails (condition violation, duplicate unique field, missing entity for delete), the entire transaction is rolled back — no partial writes. A `createEntity` whose unique field's value another entity holds fails with `409 UNIQUE_VALUE_EXISTS`, naming the field as a standalone create does, in `error.details`: `{ field, operationIndex }`. Any other failed condition fails with `409 TRANSACTION_FAILED`. A transaction that meets another write to one of its items at the same moment is run again, up to twice, and fails with `409 TRANSACTION_CONFLICT` only if the conflict outlasts that. A `createMutual` for an already-linked pair fails with `409 MUTUAL_EXISTS`, and an `updateMutual` or `deleteMutual` for an unlinked pair with `404 MUTUAL_NOT_FOUND`. A `createMutual` can link to an entity that a `createEntity` in the same transaction creates, as long as that operation sets the `entityId`.

**Events**: Events (`ENTITY_CREATED`, `ENTITY_UPDATED`, `ENTITY_DELETED`, and the same mutual events the standalone `createMutual`/`editMutual`/`deleteMutual` publish) are published only after the transaction commits successfully. Replication, tag, and mutual processors work normally.

### Mutual actions

| Action | Description |
|--------|-------------|
| `createMutual(byType, entityType, byId, entityId, payload?, opts?)` | Create mutual relationship. |
| `editMutual(byType, entityType, byId, entityId, payload, opts?)` | Update mutual data. |
| `deleteMutual(byType, entityType, byId, entityId, opts?)` | Delete mutual relationship. |
| `getMutual(byType, entityType, byId, entityId)` | Fetch single mutual (non-hook). |



### Auto-propagation

When you call `createEntity`, `editEntity`, or `deleteEntity`, the store automatically propagates changes to related stores:

- **Create**: New entity is added to matching tag stores and mutual stores (based on `mutualFields` in the entity config)
- **Edit**: Updated data propagates to mutual stores (both sides) and tag stores
- **Delete**: Entity is removed from all mutual and tag stores

This means `useMutuals` and `useTaggedEntities` reflect changes immediately without a manual refetch.

---

## WebSocket Hooks

Monorise provides WebSocket hooks for real-time updates. These are documented in detail on the [WebSocket](/websocket) page.

| Hook | Purpose |
|------|---------|
| `useEntityFeed(opts)` | Graph-aware real-time feed for an entity — recommended for most apps |
| `useEntitySocket(entityType, opts?)` | Subscribe to all CRUD events for an entity type |
| `useMutualSocket(byType, byId, entityType, opts?)` | Subscribe to mutual changes for a specific entity pair |
| `useEphemeralSocket(channel, opts?)` | Non-persisted messages (typing indicators, presence) |

The feed hook auto-updates the same stores that `useEntities` and `useMutuals` read from — no new API to learn. See the [WebSocket chat example](/websocket#example-chat-app) for a complete working app with entity feed, unread tracking, typing indicators, and connection recovery.
