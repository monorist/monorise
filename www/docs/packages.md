# Packages

Monorise is available as a single combined package or as individual packages.

## Combined package

```bash
npm install monorise
```

Import from subpaths:

```ts
import { defineEntity } from 'monorise/base';
import { useEntities, useMutuals } from 'monorise/react';
import CoreFactory from 'monorise/core';
const { monorise } = await import('monorise/sst');
import { createProxyHandler } from 'monorise/proxy';
```

## Individual packages

| Package | Role | Install |
|---------|------|---------|
| `@monorise/base` | Entity config + schema/types (Zod) | `npm i @monorise/base` |
| `@monorise/core` | Hono API, DynamoDB repositories, processors, event utils | `npm i @monorise/core` |
| `@monorise/cli` | Generates `.monorise/config.ts` + `.monorise/handle.ts` | `npm i @monorise/cli` |
| `@monorise/react` | Client SDK — hooks, stores, axios helpers | `npm i @monorise/react` |
| `@monorise/sst` | SST v4 module — API, bus, table, queues, processors | `npm i @monorise/sst` |
| `@monorise/proxy` | Server-side proxy route: `createProxyHandler`, rules, ticket generation | `npm i @monorise/proxy` |

## `monorise/base`

The foundation package. Exports `defineEntity`, `defineLink` and `relation`, the `Entity` enum, and the `EntitySchemaMap`, `CreatedEntity` and `DraftEntity` types. All entity configurations are built on Zod schemas.

## `monorise/core`

The backend runtime. Provides:
- **Hono API handlers** for entity, mutual, and tag CRUD
- **DynamoDB repositories** for single-table access patterns
- **Processors** (mutual, tag, tree, replication) for keeping denormalized data in sync
- **Event utilities** for EventBridge integration

## `monorise/cli`

The code generation tool. Watches your entity config files and generates:
- `.monorise/config.ts` — aggregated entity types, schemas, and configs
- `.monorise/handlers/*.ts` — one entry per Lambda function, which `MonoriseCore` points each function at. Each imports only its own entry in `monorise/core/handlers/*`, so a function's bundle carries only what it runs: the analytics SDK clients only in analytics functions, your custom routes only in the API's.
- `.monorise/handle.ts` — every handler in one file, kept for code that still points at it

`monorise dev` regenerates on every save of an entity config, the API key policy file, or a project file the configs import, such as a shared mutual config or `monorise.config.ts`. Each run reads them as they are on disk, without a restart.

## `monorise/react`

The frontend SDK for React applications. Provides:
- **Hooks**: `useEntities`, `useEntity`, `useMutuals`, `useTaggedEntities`
- **WebSocket hooks**: `useEntityFeed`, `useEntitySocket`, `useMutualSocket`, `useEphemeralSocket`
- **Actions**: `createEntity`, `editEntity`, `deleteEntity`, `createMutual`
- **State management**: Zustand-based stores with optimistic updates
- **Utilities**: Modal management, loading/error stores

## `monorise/proxy`

Your app's server route in front of Monorise Core. Provides:
- **`createProxyHandler()`** — reads the session, picks the caller's API key, checks per-user rules and forwards to Core. Works with Next.js, React Router, Hono and any web-standard `Request`. See [Proxy](/proxy).
- **`allow`, `deny` and the rule types** — `ProxyRules`, `RouteRules` and `ProxyRule`, typed from your generated config.
- **`generateWebSocketTicket()`** — issues a WebSocket ticket for entity feed subscriptions. Call this from a ticket route after checking the user. See [WebSocket > Entity Feed](/websocket#entity-feed).
- **`closeWebSocketConnections()`** — closes every WebSocket connection of a subscriber, such as a deactivated user. See [WebSocket > Closing a subscriber's connections](/websocket#closing-a-subscriber-s-connections).

## `monorise/sst`

The SST v4 infrastructure module. Creates:
- API Gateway + Lambda (Hono)
- DynamoDB single table with indexes
- EventBridge bus
- SQS queues for processors
- DynamoDB stream for replication

## Where to look in the repo

| Area | Path |
|------|------|
| Core API + processors | `packages/core/*` |
| SST v4 module | `packages/sst/*` |
| CLI generator | `packages/cli/*` |
| Shared types | `packages/base/*` |
| React SDK | `packages/react/*` |
| Proxy helpers | `packages/proxy/*` |
