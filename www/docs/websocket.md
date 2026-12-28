# WebSocket

Monorise includes optional WebSocket support for real-time entity and mutual updates. It follows the same philosophy as the rest of monorise: HTTP for mutations (reliable), WebSocket for live updates (efficient).

::: warning
WebSocket is an optional feature. Your app works fine without it — `useEntities` and `useMutuals` fetch via HTTP. WebSocket adds real-time push on top of that.
:::

## Enabling WebSocket

Add `webSocket: { enabled: true }` to your MonoriseCore config:

```ts
// sst.config.ts
const core = new monorise.module.Core('app', {
  webSocket: { enabled: true },
  allowOrigins: ['http://localhost:3000'],
});
```

This provisions:
- An API Gateway WebSocket API (`$connect`, `$disconnect`, `$default` routes)
- A broadcast Lambda that subscribes to DynamoDB Streams and pushes changes to connected clients
- Connection and subscription records in the existing single table

List the entity types to broadcast with `entityTypes`. The broadcast Lambda then reads only those types' records from the table stream, so writes to other types never invoke it, and nothing about other types reaches a client:

```ts
webSocket: {
  enabled: true,
  entityTypes: [Entity.WORKSPACE, Entity.CHANNEL, Entity.MESSAGE],
},
```

A relationship is broadcast when both its entity types are listed, since its record carries the other entity's data. Without `entityTypes`, every entity type is broadcast and every write in the table invokes the Lambda.

A change to `entityTypes` can take a few minutes to apply after the deploy finishes, because Lambda updates the stream's filter in the background. Until then, live events of a type you added don't arrive.

## Connecting

A client connects with a **ticket**: issued by your server, used once, and valid for 30 minutes. The ticket names:

- **the subscriber**: who the connection belongs to, such as the signed-in user;
- **the feed**: an entity and the entity types to follow around it;
- **grants**: what else the connection may subscribe to. A connection may subscribe to nothing a ticket doesn't grant. That covers entity subscriptions, relationship subscriptions and ephemeral channels, for sending as well as receiving.

A ticket request answers `{ ticket, wsUrl, expiresIn }`. Connect to `wsUrl` with the ticket as its query string, `${wsUrl}?ticket=${ticket}`, within `expiresIn` seconds; `wsUrl` itself has no query string. `useEntityFeed` and a socket started with `getTicket` do this for you.

A connection without a valid ticket is refused with a 401. So is `?token=`, which takes the token as the subscriber's ID without checking it. For local development only, `webSocket: { enabled: true, allowUnverifiedTokens: true }` accepts it again, and such a connection may subscribe to anything.

::: warning Upgrading
Connections with `?token=` (or an `Authorization` header) used to be accepted unchecked. They are now refused unless `allowUnverifiedTokens` is on. Connect the shared socket with a ticket instead: see [Subscription Types](#subscription-types).
:::

## AWS account setup

API Gateway writes WebSocket access logs through a CloudWatch role that is set once per AWS account and region, not per API. On deploy, SST reads that setting:

- **A role is already set:** SST uses it and creates nothing. That's the case in a region where a REST or WebSocket API already logs, or an earlier deploy set it.
- **No role is set:** SST creates an IAM role whose name starts with `APIGatewayPushToCloudWatchLogsRole`, and points the account at it with an `aws:apigateway:Account` resource named `<id>-websocketAPIGatewayAccountSetup`.

SST has no option to skip this. Both are created with `retainOnDelete`, so removing the stage that created them, or deploying it again, leaves them in place, and the other stages and apps in the account keep logging.

That's why `@monorise/sst` needs SST 4.17.1 or later. Before 4.17.1 only the role was retained: once the setting was in place, SST stopped declaring the account resource, so the creating stage's next deploy deleted it, and so did `sst remove`, unsetting the role for every REST and WebSocket API in that region. If a stage set it on an earlier version, check the setting after that stage's first deploy on 4.17.1 or later.

To manage the role yourself, set it once per region before the first deploy, and SST leaves it alone. The role must trust `apigateway.amazonaws.com` and have the `AmazonAPIGatewayPushToCloudWatchLogs` managed policy, as SST's does. Set it in the API Gateway console's Settings, or with `aws apigateway update-account --region <region> --patch-operations op=replace,path=/cloudwatchRoleArn,value=<role ARN>`.

## Subscription Types

An entity or relationship event carries the record as the HTTP API returns it, in `payload.data`. For an entity that's `entityType`, `entityId`, `data`, `createdAt` and `updatedAt`. A relationship adds `byEntityType`, `byEntityId`, `mutualId`, `mutualData` and `mutualUpdatedAt`, and `dataUpdatedAt`, the version of the entity data it carries, when the relationship has it. A delete carries no data. Every field of the entity is sent to every connection allowed to receive its type, unless its ticket names a [`policy`](#hiding-fields-from-a-connection).

Monorise supports four subscription types, from low-level to high-level:

| Type | Hook | Purpose | Ticket |
|------|------|---------|--------|
| Entity | `useEntitySocket` | All CRUD events for an entity type | `grants.entityTypes` |
| Mutual | `useMutualSocket` | Mutual changes for a specific entity pair | `grants.mutuals` |
| Ephemeral | `useEphemeralSocket` | Non-persisted messages (typing indicators, presence) | `grants.channels` |
| Feed | `useEntityFeed` | Graph-aware: all changes relevant to an entity | its feed |

The first three share one socket. Start it with a function that fetches a fresh ticket from your server, since each connect and reconnect uses a new one:

```ts
import { initializeWebSocketManager, WebSocketManager } from 'monorise/react';

initializeWebSocketManager(WebSocketManager, wsUrl, {
  getTicket: async () => {
    const res = await fetch('/api/ws/ticket', { method: 'POST' });
    return (await res.json()).ticket;
  },
});
```

The ticket's grants say what these hooks may subscribe to. A subscription it doesn't grant gets an `error` message with code `NOT_ALLOWED`.

### Entity socket

Subscribe to all changes of an entity type. Returns an array, consistent with `useEntities`.

```ts
const { entities, isLoading, isSubscribed, fetchMore, hasMore } =
  useEntitySocket(Entity.CHANNEL);
```

When a channel is created, updated, or deleted anywhere, all subscribers receive the update and the local store is updated automatically.

### Mutual socket

Subscribe to mutual changes for a specific entity pair. Returns an array, consistent with `useMutuals`.

```ts
const { mutuals, isLoading, isSubscribed, fetchMore, hasMore } =
  useMutualSocket(Entity.CHANNEL, channelId, Entity.MESSAGE, { limit: 50 });
```

Fetches messages via HTTP on mount, then receives real-time updates via WebSocket. Auto-refetches on reconnect to fill any gaps.

### Ephemeral socket

Send and receive non-persisted messages on a named channel. Nothing is stored in DynamoDB.

```ts
// Receive
useEphemeralSocket<{ userId: string; type: 'typing' | 'stopped' }>(
  `channel:${channelId}:typing`,
  {
    onMessage: (data, senderId) => {
      // Handle typing indicator
    },
  },
);

// Send
const { send } = useEphemeralSocket<{ userId: string; type: 'typing' }>(
  `channel:${channelId}:typing`,
);
send({ userId: currentUserId, type: 'typing' });
```

Use cases: typing indicators, live cursors, presence, any transient state that doesn't need persistence.

`useEphemeralSocket` uses the shared socket when the app started one with `initializeWebSocketManager`. Without one, it uses the connection of the most recently mounted [`useEntityFeed`](#entity-feed), so an app with a feed needs no second socket. Neither hook is called differently. The feed's ticket must grant the channel in `grants.channels`, for example `channels: ['typing:*']`.

- `isSubscribed` is `false` until a feed is mounted, and the hook subscribes once one is, whichever mounts first.
- The hook follows the feed's connection across ticket renewals and reconnects, and moves to the earlier feed if the most recent one unmounts.
- A message sent while the feed has no connected socket (before its first one opens, while one is opening, or after a drop) is held and sent once a socket is connected (up to the latest 100). So a held message can arrive late, for example after a reconnect: give signals like typing a time, or let them expire, if a late one matters. Ephemeral messages aren't stored or replayed by the server, so one that reaches the server while nobody is subscribed is gone.
- The server leaves the sending connection out, and `senderId` is the ticket's `subscriberId`.

### Entity feed

Subscribe to **everything relevant to an entity** based on the mutual graph. This is the recommended approach for most apps.

```ts
import { useEntityFeed } from 'monorise/react';

const { isConnected, error } = useEntityFeed({
  entityType: Entity.USER,
  entityId: userId,
});
```

When User A has a mutual with Channel X, and a new message is created in Channel X, User A receives the update automatically. No manual per-channel subscription needed.

The feed hook:
- Fetches a ticket via your ticket route (or the default one `monorise init` generates)
- Connects to WebSocket with the ticket
- Routes all broadcast events into the entity and mutual stores
- Refreshes the ticket before expiry
- Refills the lists it updates via HTTP on every connect, the first included (see [Catching up](#catching-up))
- Reconnects after a drop, and says when it gives up (see [Connection status](#connection-status))

::: tip
`useEntityFeed` doesn't replace `useEntities` or `useMutuals` — it supplements them. Your existing hooks continue to work exactly as before. The feed just keeps their stores updated in real-time.
:::

A list that live updates reach can hold its entries in any order: a read returns them in the server's order, while a live event adds a new entry at the end. Sort the list before you show it, by `createdAt` or a field of your own.

## Entity Feed

The entity feed deserves a deeper explanation since it's the primary way to add real-time updates to your app.

### How it works

1. Your app calls `useEntityFeed({ entityType: Entity.USER, entityId: userId })`
2. The hook requests a **ticket** from monorise (via your proxy or the default route)
3. The ticket carries the entity identity and allowed feed types
4. The hook connects to WebSocket with the ticket
5. The `$connect` handler validates the ticket and creates a feed subscription
6. When a change reaches that entity's feed (see [What a feed receives](#what-a-feed-receives)), the broadcast handler pushes the event

### What a feed receives

A feed follows one entity, its ticket's `entityType` and `entityId`, and the entity types in its ticket's `feedTypes`. A change to a record B, of a type the feed follows, reaches the feed only when B is the feed's entity or is directly linked to it. A deleted link doesn't count, though DynamoDB keeps its record for up to about 48 hours:

- **A change to B itself** (`entity.created`, `entity.updated`, `entity.deleted`) reaches feeds whose entity is B, or is linked to B.
- **A change to a link from A to B** (`mutual.created`, `mutual.updated`, `mutual.deleted`, carrying B's data) reaches feeds whose entity is A, or is linked to A. It updates the `A/B` relationship list in the store.

Deleting a relationship doesn't remove its record at once: the record gets an `expiresAt`, and DynamoDB removes it later. Core reads leave an expiring record out, and broadcasts treat it as gone too: the delete arrives as `mutual.deleted` with no data, and the record's removal later sends `mutual.deleted` again, which changes nothing. The React hooks also take any `mutual.created` or `mutual.updated` whose data carries `expiresAt` as a delete, as a server from before this sends one.

Nothing travels further than one link. Take a workspace feed with `feedTypes: [channel, message]`, where the workspace is linked to its channels and each channel to its messages:

- A new message M in channel C arrives as `mutual.created` on the `channel/C/message` list, because the workspace is linked to C. Its own `entity.created` doesn't arrive, because the workspace isn't linked to M.
- An edit to M arrives the same way. Replication updates the copy of M stored on the channel-to-message link, and that change reaches the workspace feed as `mutual.updated` on `channel/C/message`.

Broadcasts come from the table's change stream, which keeps order only within one partition key. Records under different keys, even ones written in the same transaction (a link from a channel to a reply and a link from a member to the same message, say), can arrive in either order, and not together. Don't assume a transaction's records arrive at once or in the order they were written.

So show what a feed updates from the lists it updates. Read a channel's messages with `useMutuals(Entity.CHANNEL, Entity.MESSAGE, channelId)`, not each message with `useEntity`. A record more than one link from the feed's entity gets no live updates from that feed: open a feed closer to it, or refetch it.

### Default vs custom ticket endpoint

This follows the same pattern as `customUrl` in `useEntities` and `useMutuals`:

**Default (internal apps)** — `POST /api/core/ws/ticket/:entityType/:entityId`, the route `monorise init` generates, with no user-level auth (API key only). It answers 404 for an entity type your project doesn't have. The [proxy](/proxy#websocket-tickets) doesn't forward ticket requests, so this route sits next to it:

::: warning
The default route issues tickets for any entity without user authentication, and names the feed entity as the subscriber. Use this only for local development and internal tooling. For client-facing apps, always use a custom `ticketEndpoint` with your own auth.
:::

```ts
useEntityFeed({
  entityType: Entity.USER,
  entityId: userId,
});
```

**Custom (client-facing apps)** — your own proxy route with auth:

```ts
useEntityFeed({
  entityType: Entity.USER,
  entityId: userId,
  ticketEndpoint: '/api/ws/ticket',
});
```

### Ticket proxy route

For client-facing apps, create a proxy route that validates auth and issues a ticket:

```ts
// /api/ws/ticket/route.ts
import { generateWebSocketTicket } from 'monorise/proxy';
import { Entity } from './monorise/entities';

export async function POST(req) {
  const session = await getSession(req); // your auth
  const { entityType, entityId } = await req.json();

  // Your authorization logic
  if (entityId !== session.userId) {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }

  const ticket = await generateWebSocketTicket({
    subscriberId: session.userId, // from your session, never the request
    entityType,
    entityId,
    feedTypes: [Entity.CHANNEL, Entity.MESSAGE],
    // Optional: what the connection may subscribe to beyond its feed.
    grants: {
      channels: [`workspace:${entityId}:typing`],
    },
  });

  return Response.json(ticket);
}
```

`generateWebSocketTicket()` handles the monorise API call internally. You control auth, which feed types each app gets, and what each connection may subscribe to.

- **`subscriberId`** is who the connection belongs to, and defaults to `entityId`, which suits a feed that follows the user themselves. Set it when the feed follows something shared, such as a workspace every staff member follows, so you can [close one person's connections](#closing-a-subscriber-s-connections).
- **`grants`** take `entityTypes`, `mutuals` (`{ byEntityType, byEntityId, entityType }`) and `channels`. A channel ending in `*` grants every channel that starts with what comes before it, such as `typing:*`.

### Per-app feed control

Different apps can issue tickets with different feed types:

```ts
// Client app — limited feed
feedTypes: [Entity.CHANNEL, Entity.MESSAGE]

// Admin app — full feed
feedTypes: [Entity.CHANNEL, Entity.MESSAGE, Entity.AUDIT_LOG, Entity.PAYMENT]
```

The ticket carries the whitelist. The broadcast handler only pushes events for entity types in the whitelist.

### Hiding fields from a connection

By default an event carries every field, including ones your [API key policies](/api-keys) hide from the same user over HTTP. Name a policy on the ticket, and the connection sees only what that policy can read:

```ts
await generateWebSocketTicket({
  subscriberId: session.userId,
  entityType: Entity.WORKSPACE,
  entityId: workspaceId,
  feedTypes: [Entity.CHANNEL, Entity.MESSAGE],
  policy: 'client', // the policy of the key this app's proxy uses
});
```

- Fields the policy can't read are left out of `data` and `mutualData`, as in HTTP responses.
- An event about an entity type, or a direction of a relationship, that it can't read isn't sent.
- A feed gets events about a linked entity only if the policy can read the relationship from the feed's entity to it.
- A granted entity type (`grants.entityTypes`) sends nothing unless the policy can `list` that type.
- `feedTypes` leaves out types the policy can't see. Without `feedTypes`, the feed follows only types it can reach through relationships it can read.
- It covers the feed and the ticket's `entityTypes` and `mutuals` grants. Ephemeral messages are sent as they are.

A ticket request that names an unknown policy answers 400. That includes `default` in a project that hasn't defined it, though its API keys work: leave `policy` out until you do. Deploy a Core that supports `policy` before you pass it: `generateWebSocketTicket` throws if Core issued the ticket without it. If a deploy removes or breaks the policy, connections under it receive nothing until they connect again with a valid one.

::: tip
Name a policy and `feedTypes` for every client-facing app. Without `feedTypes`, a feed follows every entity type your relationships can reach from its entity.
:::

### Closing a subscriber's connections

To cut someone off at once, such as a user you deactivate, close their connections from your server:

```ts
import { closeWebSocketConnections } from 'monorise/proxy';

await closeWebSocketConnections({ subscriberId: user.id }); // → { closed: 2 }
```

This calls `DELETE /core/ws/subscriber/:subscriberId/connections`, which takes a `full` key like the ticket route. Each connection's records are removed first, so it gets no further broadcast and may subscribe to nothing, then API Gateway closes it. Tickets issued to the subscriber before the call no longer connect. Stop issuing them new tickets too, or their client reconnects with one.

### Catching up

The server doesn't replay broadcasts. A change made before the socket opens, such as while the ticket is fetched just after a page loaded its lists, or while it's down, is only seen by reading again. So on every connect, the first included, the feed refills the relationship lists it updates that were already loaded. A ticket renewal that took over from a socket still open is the exception (see [Ticket refresh](#ticket-refresh)): nothing was missed, so nothing is read again, and `onConnected` isn't called.

- lists keyed by the feed's own entity;
- lists of a type in the ticket's `feedTypes`, which the ticket response returns, such as `channel/C/message` for a feed that follows messages.

Each is the same read as `useMutuals`' `refetch`, which `refetchMutuals(byEntityType, entityType, byEntityId)` also does, with the `limit` and `params` the list was first read with, so a list opened with `{ limit: 50 }` refills its first 50. Links this client changed a moment ago are kept as it left them. Single relationships, chain queries and entity lists (`useEntities`) aren't refilled. For those, and anything else you show that the feed updates, use `onConnected`:

```ts
useEntityFeed({
  entityType: Entity.WORKSPACE,
  entityId: workspaceId,
  onConnected: ({ isReconnect }) => {
    // e.g. refetch a useEntities list the feed updates
  },
});
```

### Connection status

```ts
const { isConnected, error, reconnect } = useEntityFeed({ ... });

// isConnected: true when WebSocket is open
// error?.code: 'TICKET_UNAUTHORIZED' | 'RECONNECT_GAVE_UP'
```

A failed attempt to connect, whether the ticket route failed, the socket dropped or it never opened, is retried with a fresh ticket after 2, 4, 8, 16 and 32 seconds. A connection that stays up for 5 seconds starts the count again. After five failed attempts in a row the hook stops and sets `error.code` to `'RECONNECT_GAVE_UP'`, with the last failure in `error.message`, so you can tell the user live updates have paused. Call `reconnect()` to try again from a fresh count, for example from a "Retry" button. The hook also tries again when the browser comes back online or wakes from sleep, and clears the error once connected.

A ticket route that answers 401 or 403 sets `'TICKET_UNAUTHORIZED'` and isn't retried: sign the user in again. If renewing the ticket fails while the socket is still open, the socket keeps delivering and `isConnected` stays `true`; the hook tries to renew again a minute later.

### Ticket refresh

A ticket is checked when the socket connects, and expires after 30 minutes. The hook renews it 2 minutes before then, by opening a new socket with a fresh ticket, which picks up any change to what the ticket route grants. The old socket keeps delivering until the new one opens, then closes, so no broadcast falls between them, and the lists aren't read again. If the old socket dropped before the new one opened, the hook refills them as after any reconnect. If the new socket doesn't open, the old one keeps delivering and the hook tries again a minute later. API Gateway closes any socket after 2 hours, so renewing also keeps a long session from reaching that limit.

The developer never manages refresh. If the user's auth session expires, the proxy returns 401 and `error.code` becomes `'TICKET_UNAUTHORIZED'` — show a login screen.

## DynamoDB Schema

All WebSocket records live in the same single table as entities and mutuals, using consistent conventions:

| Record | PK | SK |
|--------|----|----|
| Connection | `CONN#{connectionId}` | `#METADATA#` |
| Ticket | `TICKET#{ticketId}` | `#METADATA#` |
| Entity subscription | `SUB#ENTITY#{entityType}` | `CONN#{connectionId}` |
| Mutual subscription | `SUB#MUTUAL#{byEntityType}#{byEntityId}#{entityType}` | `CONN#{connectionId}` |
| Ephemeral subscription | `SUB#EPHEMERAL#{channel}` | `CONN#{connectionId}` |
| Feed subscription | `SUB#FEED#{entityType}#{entityId}` | `CONN#{connectionId}` |
| Subscriber's connection | `SUB#SUBSCRIBER#{subscriberId}` | `CONN#{connectionId}` |
| Subscriber closed | `SUB#SUBSCRIBER#{subscriberId}` | `#CLOSED#` |
| Feed note | `SUB#FEEDTYPE#{followedEntityType}` | `{feedEntityType}` |
| Feed follower | `SUB#FEEDTYPE#{followedEntityType}#{feedEntityType}` | `CONN#{connectionId}` |

Entity, mutual and ephemeral subscriptions set `R1PK = CONN#{connectionId}` for reverse lookup on disconnect. The feed, feed follower and subscriber records are found by key, from the connection record, which keeps the ticket's `feedTypes` for this. Tickets use DynamoDB TTL (`expiresAt`) for automatic cleanup.

A feed note says that a live feed of `{feedEntityType}` may follow `{followedEntityType}`. Each connect renews it for 2 hours and 5 minutes, longer than API Gateway keeps a connection open, and it's never removed early. A feed follower record says that one live connection's feed does. A connect writes one for each type in its ticket's `feedTypes`, right after its feed record, and its disconnect removes them, before the feed record.

A change to a type no note names skips the feed fan-out. For each noted feed entity type, the broadcast reads one follower record, and skips the type if no live connection follows it. A read that fails counts as followed. So after you drop a type from your tickets' `feedTypes`, its changes stop costing a fan-out once the last connection whose ticket had it closes: within about 30 minutes for clients that renew their ticket, as the React hooks do, and within 2 hours, when API Gateway closes it, for any other. Otherwise the broadcast reads only the changed entity's relationships with the followed feed entity types, so a channel with thousands of messages costs one small query, not one per message.

That's one small write per feed type at connect, and one small read per noted feed entity type for each changed type in a batch. A note that may stand for a connection with no follower record counts as followed, without the read: one last renewed by a version of Monorise that wrote no follower records, or one within 2 hours and 5 minutes of the first renewal that did (its `followersCompleteFrom`). So a connection opened before an upgrade is never skipped.

## Delivery and retries

The broadcast function reads who to send each change to from DynamoDB. Its DynamoDB client makes up to 6 attempts, with exponential backoff, where the SDK's default is 3, so a brief DynamoDB error doesn't stop a broadcast. The API and the `$connect`, `$disconnect` and `$default` functions keep the default.

If the error lasts beyond those attempts (a 5xx, throttling, a timeout or a dropped connection), the function reports the change as failed and Lambda runs it again, up to 3 times. While it does, later changes from the same part of the stream wait; on a small table that's most of them. Lambda also gives up on a change once it's 5 minutes old, which can happen before its turn comes if the function falls behind. A change Lambda gives up on goes to the broadcast dead-letter queue, `<app>-<stage>-<id>-ws-broadcast-dlq`, and open connections don't get it: they see it the next time they read (see [Catching up](#catching-up)). Unless `alarms` is `false`, a CloudWatch alarm fires for each minute in which a change goes to the queue, and clears the next minute without one. A message in the queue names only the failed part of the stream, not the change, so nothing replays it, and it's deleted after a day. The function's logs have the error, as `Error broadcasting, to be retried:`.

A change that fails for any other reason, such as data that can't be read, would fail the same way every time. It's logged as `Error broadcasting:` and skipped.

A send to one connection that fails isn't retried, so one connection's error doesn't send the change again to every other connection. A connection that's gone has its subscription removed, as described in [Connection Cleanup](#connection-cleanup).

Delivery is at least once. When Lambda runs a change again, it also runs the changes after it in the same batch, so a connection can get a change more than once: once for the first run and once for each retry, up to 4 times. Each message has a new `id`, so the `id` doesn't show it's a repeat. A repeat carries the same data, and changes run again in their order, so once the retries finish, the last message a connection got about a record is its latest change. The React hooks keep the newer copy of an entity by its `updatedAt`. A client of your own should accept the same change more than once.

A retry can also send an older change after a newer one a connection already has. If a link was updated and then deleted in the same batch, and the update failed, the retry sends the update again after the delete, and the deleted item shows again for a moment, until the delete, which runs after it, removes it. The item stays only if the delete's own record then fails all its retries. Reading again, such as a refresh or a reconnect, removes it.

## Connection Cleanup

Three-layer strategy:

1. **`$disconnect` handler** — reads the connection record and queries R1 GSI by connectionId, then deletes all subscription records in parallel
2. **GoneException handling** — when broadcasting to a dead connection, the stale subscription record is deleted, unless it was written in the last 30 seconds: API Gateway opens a connection only after its `$connect` handler returns, and a broadcast in between gets the same 410
3. **DynamoDB TTL** — connection and ticket records have `expiresAt` as a safety net for orphaned records. A feed follower record counts only until its `expiresAt`, 2 hours and 5 minutes after its connect, since TTL can remove it later than that

## Architecture

```
Browser                     AWS
───────                     ───

useEntityFeed()
  │
  ├─ POST /api/.../ws/ticket ──► Hono Lambda ──► DynamoDB (TICKET#)
  │  ◄── { ticket, wsUrl, expiresIn }
  │
  ├─ wss://wsUrl?ticket=... ──► API GW WebSocket
  │                               │
  │                               ├─ $connect ──► validate ticket
  │                               │               create CONN#, feed followers, SUB#FEED#
  │                               │
  │                               ├─ $default ──► route subscribe/ephemeral
  │                               │
  │                               └─ $disconnect ──► cleanup via R1 GSI
  │
  │  DynamoDB Stream ──► broadcast Lambda
  │                        │
  │                        ├─ entity change? ──► query SUB#ENTITY# subscribers
  │                        ├─ mutual change? ──► query SUB#MUTUAL# subscribers
  │                        └─ any change? ──► feed notes and followers, then SUB#FEED# of related feed entities
  │
  ◄── { type: 'entity.created', payload: ... }
       (auto-updates zustand store)
```

## Example: Chat App

A full working chat application demonstrates the WebSocket features end-to-end.

**[Live demo](https://d1n9mvjkvdjtz1.cloudfront.net/)** · **[Source code](https://github.com/monorist/monorise/tree/main/examples/websocket-chat)**

### What it demonstrates

- **Entity feed** — `useEntityFeed` provides real-time updates across all joined channels with a single hook
- **Channel membership** — users join channels via mutuals; sidebar separates "Joined" and "Browse" sections
- **Unread messages** — `lastReadAt` stored as mutual data between user and channel, unread count badge in the sidebar, "New" divider in the conversation view
- **Typing indicators** — `useEphemeralSocket` for non-persisted real-time events
- **Connection recovery** — automatic reconnect after network drops and sleep/wake

### Key patterns

#### Setting up the feed

```tsx
function ChatApp({ currentUserId }) {
  const { isConnected, error } = useEntityFeed({
    entityType: Entity.USER,
    entityId: currentUserId,
  });

  // Existing hooks automatically reflect real-time changes
  const { mutuals: joinedChannels } = useMutuals(
    Entity.USER, Entity.CHANNEL, currentUserId,
  );
}
```

#### Tracking unread messages

Store a `lastReadAt` timestamp as mutual data between user and channel. When the user views a channel, update it:

```tsx
// Mark channel as read
editMutual(Entity.USER, Entity.CHANNEL, userId, channelId, {
  lastReadAt: new Date().toISOString(),
});
```

Count unread messages by listening for incoming feed messages on non-active channels:

```tsx
const ws = getWebSocketManager();
ws.onMessage((msg) => {
  if (msg.type !== 'mutual.created') return;
  const { byEntityType, mutualEntityType, byEntityId } = msg.payload;
  if (byEntityType !== 'channel' || mutualEntityType !== 'message') return;
  if (byEntityId === selectedChannelId) return; // skip active channel
  // increment unread count for byEntityId
});
```

#### Typing indicators

```tsx
// Send
const { send } = useEphemeralSocket(`channel:${channelId}:typing`);
send({ type: 'typing', userId, userName });

// Receive
useEphemeralSocket(`channel:${channelId}:typing`, {
  onMessage: (data) => {
    // show typing indicator for data.userName
  },
});
```
