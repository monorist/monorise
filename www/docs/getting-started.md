# Getting Started

Monorise is an open-source fullstack serverless data framework for applications built on DynamoDB. It provides a shared data model (schemas + relationships), a ready-made API surface (entities, mutuals, tags), background processors to keep denormalized access patterns in sync, and an opt-in analytics pipeline that streams every change to Athena.

## What it solves

- **Single-table DynamoDB modeling** without hand-writing complex queries.
- **Relational-style access** via `Entity`, `Mutual`, and `Tag` concepts.
- **Event-driven maintenance** (mutual/tag/tree processors + replication).
- **Built-in analytics** — opt-in CDC pipeline to S3 + Athena: query current state and full history with SQL.
- **Zero schema drift** — One Zod config drives DB, API, and frontend types. `monorise dev` auto-regenerates on every change.

New to v2? See [what's new](/whats-new-v2). Working with coding agents? See [Building with agents](/building-with-agents).

## Prerequisites

- Node.js 20+
- npm 10+
- AWS account/infrastructure context for runtime integration (SST + DynamoDB)

## Quickstart

### 1. Create a new project

```bash
npx monorise init --name my-app
```

This single command creates a production-ready monorepo:

```
my-app/
├── apps/web/                        # Next.js frontend (Tailwind CSS)
│   ├── app/
│   │   ├── layout.tsx                # GlobalInitializer + GlobalLoader wired in
│   │   ├── page.tsx                  # Example page with useEntities + createEntity
│   │   ├── globals.css               # Shadcn theme variables (oklch)
│   │   └── api/
│   │       └── core/
│   │           ├── [...path]/route.ts    # Proxy to monorise: createProxyHandler
│   │           └── ws/ticket/…/route.ts  # WebSocket tickets for useEntityFeed
│   ├── components/
│   │   ├── global-initializer.tsx    # Monorise store configuration
│   │   ├── global-loader.tsx         # Full-screen interruptive loading overlay
│   │   └── ui/                       # Shadcn UI components (button, card, input, label)
│   └── lib/utils.ts                  # cn() — clsx + tailwind-merge helper
├── services/core/         # Hono backend routes
│   └── routes.ts
├── monorise/configs/      # Entity definitions
│   ├── user.ts            # Starter User entity — mutual with Team
│   └── team.ts            # Starter Team entity — mutual with User
├── monorise/mutuals/      # Shared mutual relationship configs
│   └── team-membership.ts # createMutualConfig — referenced by both sides
├── monorise/api-keys.ts   # API key policies — narrow the default key here
├── monorise.config.ts     # Points to configs dir, custom routes, API key policies
├── sst.config.ts          # SST v4 + Monorise module configured
├── tsconfig.json          # Path aliases (#/monorise, #/monorise/*, #/*)
└── .monorise/             # Generated types + handlers (do not edit)
    ├── config.ts          # Entity enum, types, EntityConfig — import from '#/monorise'
    ├── index.ts           # Re-exports config.ts, for older aliases
    ├── handlers/          # One entry per Lambda function, which MonoriseCore deploys
    └── handle.ts          # Every handler in one file, for code that still points at it
```

### What's included out of the box

| Feature | Description |
|---------|-------------|
| **Shadcn UI** | Pre-installed button, card, input, label components with theme variables |
| **Global Loader** | `useInterruptiveLoadStore` → full-screen loading overlay via portal |
| **Global Initializer** | Calls `Monorise.config()` with your entity config on app mount |
| **API Proxy** | One route at `/api/core/*` that forwards to monorise with [`createProxyHandler`](/proxy); add sign-in and rules as you go |
| **Mutual relationship** | `User` <-> `Team` via `createMutualConfig`, showing a shared, validated mutual schema |
| **Path Aliases** | `#/monorise` (or `#/monorise/*`) for generated types, `#/*` for app-local imports |

### 2. Start development

```bash
cd my-app
npx sst dev
```

That's it! Open `http://localhost:3000` to see the example app.

To inspect and manage the configured data in a local dashboard, run this in
another terminal:

```bash
npx monorise devtool
```

The dashboard opens at `http://127.0.0.1:6767`. It can use the local application
proxy or connect to a deployed SST stage. See the [Devtool guide](/devtool) for
entity CRUD, tag queries, mutual CRUD, stage discovery, and API-key selection.

## Understanding the structure

### Entity config (`monorise/configs/user.ts`)

Define your data model with Zod:

```ts
import { createEntityConfig } from 'monorise/base';
import { z } from 'zod/v4';

const baseSchema = z
  .object({
    displayName: z.string().min(1),
    email: z.string().email(),
  })
  .partial();

const createSchema = z.object({
  displayName: z.string().min(1),
  email: z.string().email(),
});

const config = createEntityConfig({
  name: 'user',
  displayName: 'User',
  baseSchema,
  createSchema,
  searchableFields: ['displayName', 'email'],
  uniqueFields: ['email'],
});

export default config;
```

### Frontend page (`apps/web/app/page.tsx`)

Use the React hooks to interact with your data:

```tsx
'use client';

import { useEntities, createEntity } from 'monorise/react';
import { Entity } from '#/monorise';

export default function Home() {
  const { entities: users, isLoading } = useEntities(Entity.USER);

  const handleCreate = async () => {
    await createEntity(Entity.USER, {
      displayName: 'John Doe',
      email: 'john@example.com',
    });
    // The list automatically updates via the store!
  };

  return (
    <div>
      {users?.map((user) => (
        <div key={user.entityId}>
          {user.data.displayName} — {user.data.email}
        </div>
      ))}
    </div>
  );
}
```

### Mutual relationship (`monorise/mutuals/team-membership.ts`)

The scaffold also demonstrates [`createMutualConfig`](/concepts/mutuals) — a schema defined once and referenced from both sides of a relationship:

```ts
import { createMutualConfig } from 'monorise/base';
import type { Entity } from 'monorise/base';
import { z } from 'zod/v4';

const teamMembership = createMutualConfig({
  entities: ['user', 'team'] as unknown as [Entity, Entity],
  mutualDataSchema: z.object({
    role: z.enum(['member', 'admin']),
  }),
});

export default teamMembership;
```

`user.ts` and `team.ts` both import `teamMembership` and reference it in their `mutual.mutualFields`, so `mutualData` (the `role` field) is validated identically from either direction. Entity types are referenced as plain strings cast to `Entity` (`'team' as unknown as Entity`) rather than imported from `#/monorise` — that avoids a circular import, since the generated `Entity` enum is itself built from these config files.

### Build and watch commands

Generate types from entity configs:

```bash
npx monorise build
```

Watch mode for development:

```bash
npx monorise dev
```

---

## Project config (`monorise.config.ts`)

The `monorise.config.ts` file at your project root tells the CLI where to find your entity configs and custom routes:

```ts
export default {
  // Directory containing your entity config files
  configDir: './monorise/configs',

  // (Optional) Hono app for custom API routes (mounted at /core/app/*)
  customRoutes: './services/core/routes.ts',

  // (Optional) API key policies (see API Keys)
  apiKeys: './monorise/api-keys.ts',
  // (Optional) Defaults for entities that use `search`
  search: {
    maxWords: 8,
  },
};
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `configDir` | `string` | Yes | Path to directory containing entity config `.ts` files, in it or its subdirectories |
| `customRoutes` | `string` | No | Path to a Hono app module for custom routes |
| `apiKeys` | `string` | No | Path to a module that default-exports `defineApiKeyPolicies(...)`. See [API Keys](/api-keys) |
| `search` | `{ maxWords?, ignoreWords? }` | No | Defaults for entities that use [`search`](/concepts/entities#search). An entity's own setting replaces these |

::: tip
The CLI auto-detects whether your project uses the combined `monorise` package or scoped `@monorise/*` packages and generates the correct import paths in `.monorise/handlers/` and `.monorise/handle.ts` accordingly.
:::

### Entity config directory

The `configDir` should contain one `.ts` file per entity, each exporting a default `createEntityConfig` result:

```
monorise/configs/
  user.ts
  organisation.ts
  order.ts
```

As the number of entities grows, group related ones in subdirectories. The CLI loads config files at any depth:

```
monorise/configs/
  user.ts
  payment/
    order.ts
    cart.ts
    refund.ts
    instalment.ts
```

The entity is identified by its `name`, not its file path, so two files in different directories can share a file name (`payment/item.ts` and `cart/item.ts`) as long as their entity names differ. Files named `index.ts` and anything whose name starts with `.` are skipped. Every other `.ts` file is loaded as an entity config and must default export one, so keep shared schemas and helpers outside `configDir`; the build fails on a file that doesn't, and names it.

::: warning Upgrading
Before subdirectories were supported, only the files directly in `configDir` were loaded, so a subdirectory could hold shared modules. Move any such modules outside `configDir` before upgrading.
:::

Mutual configs aren't scanned. Entity configs import them, so you can organise `monorise/mutuals/` however you like, for example `monorise/mutuals/payment/order-items.ts`.

### Custom routes

The `customRoutes` file must default-export a Hono app instance. These routes are mounted under `/core/app/*`:

```ts
import { Hono } from 'hono';

const app = new Hono();

app.get('/health', (c) => c.json({ status: 'ok' }));

app.post('/custom-action', async (c) => {
  // Access DI container, entity services, etc.
  const body = await c.req.json();
  return c.json({ result: 'done' });
});

export default app;
```

## Generated code and type safety

When you run `monorise build` or `monorise dev`, the CLI generates `.monorise/config.ts` which includes:

- An `Entity` enum with all your entity names
- TypeScript types inferred from each entity's `baseSchema`
- An `EntitySchemaMap` interface mapping entity types to their schemas
- **Module augmentation** declarations that extend `monorise/base` types

The module augmentation is what makes the entire system type-safe. For example, when you call `useEntity(Entity.USER, id)`, the returned `entity.data` is strongly typed with your user schema fields — not `any`.

```ts
// Auto-generated in .monorise/config.ts
declare module 'monorise/base' {
  export enum Entity {
    USER = 'user',
  }
  export type UserType = z.infer<typeof userConfig.finalSchema>;
  export interface EntitySchemaMap {
    [Entity.USER]: UserType;
  }
}
```

::: info
You never need to write this manually — the CLI generates it from your entity configs.
:::

## SST Configuration Reference

The `monorise.module.Core` construct provisions everything you need — API Gateway, DynamoDB table, EventBridge bus, SQS queues for processors, and DynamoDB streams for replication — in a single construct.

### Enable Athena analytics

After defining your entity configs and any mutual configs, generate the analytics manifest and enable analytics in the core construct:

```bash
npx monorise build
```

```ts
const { monorise } = await import('monorise/sst');

new monorise.module.Core('core', {
  allowOrigins: ['http://localhost:3000'],
  analytics: {
    fields: {
      omit: ['passwordHash'],
    },
  },
});
```

Analytics is opt-in. It creates Athena-queryable current-state and history tables for configured entities and named mutuals, backfills existing state with `SNAPSHOT` events, and refreshes current state daily. Tables imported with `fromTableName` need DynamoDB point-in-time recovery enabled and `analytics.importedTable: { pointInTimeRecoveryEnabled: true }` before deployment. See [Analytics](/concepts/analytics) for table names, partitions, retention, and migration rules.

### What `monorise.module.Core` creates

| Resource | Description |
|----------|-------------|
| `api` | API Gateway v2 with CORS, routing to Hono Lambda |
| `table` | DynamoDB single table with GSIs and replication indexes |
| `bus` | EventBridge bus for entity events |
| `alarmTopic` | SNS topic for processor error alerts. Nothing is subscribed to it: see [Getting alarms](/sst#getting-alarms) |
| Mutual processor | SQS + Lambda for mutual relationship sync |
| Tag processor | SQS + Lambda for tag index sync |
| Tree processor | SQS + Lambda for computed relationship sync |
| Replication processor | DynamoDB stream + Lambda for denormalized data sync |
| Analytics delivery (when enabled) | DynamoDB stream capture, Firehose-to-S3 history, and daily Athena materialization |
| CloudWatch dashboard (when enabled) | Pre-built dashboard with Lambda metrics, DLQ depth, and table stats |

### Configuration options

```ts
new monorise.module.Core('core', {
  allowOrigins: ['https://myapp.com'],   // CORS origins
  allowHeaders: ['x-custom-header'],     // Additional CORS headers
  configRoot: './services/api',          // Custom config root path
  cloudwatchLogRetention: '1 week',      // Lambda log retention period
  cloudwatchDashboard: { enabled: $app.stage === 'production' },  // Dashboard only on prod
});
```

The DynamoDB table's TTL attribute is always `expiresAt` — see [Entities: TTL](/concepts/entities#ttl-time-to-live) for how to set an expiry on an entity.

For the full SST SDK reference including `QFunction`, see the [SST SDK](/sst) page.

### Development

SST's dev mode works seamlessly with monorise. The `monorise.module.Core` constructor automatically registers a dev command that runs `monorise dev` in watch mode:

```bash
npx sst dev
```

This starts your local dev environment with live Lambda functions and auto-regenerating monorise config.

### Deployment

Deploy to production using SST:

```bash
npx sst deploy --stage prod
```

For comprehensive deployment guides, environment management, and CI/CD setup, see the [SST documentation](https://sst.dev/docs).

::: warning Before you start building
Read the [Best Practices](/best-practices) guide first — especially the **edge-auth proxy pattern**. How you connect your frontend to the monorise API Gateway has significant security implications.
:::


## CLI Commands

```bash
npx monorise init     # scaffold a new project
npx monorise dev      # watch mode — regenerates on config changes
npx monorise build    # one-time build
```

## Examples

For a complete reference app, see the [Ledger example](https://github.com/monorist/monorise/tree/main/examples/ledger).

It demonstrates date-range tag queries, mutual relationships, and a custom aggregation route (`/core/app/summary`) built on top of the generated API.
