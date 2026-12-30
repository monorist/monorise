# Monorise and other databases

Monorise isn't a database. It's a backend built on DynamoDB: the table, the API, access control, live updates and typed React hooks, plus [mutuals](/concepts/mutuals), which connect one entity to another. With Amazon RDS, Aurora or another database, you choose and build most of those yourself.

This page shows what that changes, and [where a relational database is the better choice](#when-to-choose-rds-instead).

## At a glance

| | Monorise on DynamoDB | RDS or Aurora |
|---|---|---|
| **Ways in** | HTTPS requests signed with AWS credentials | A database port and login, usually inside a private network |
| **API for your app** | Included, typed from your schema | You write it, or add a tool that generates one |
| **Access control** | Keys limited by entity type, field and mutual | Database grants, plus the checks in your own API |
| **Connections** | None to manage | Limited, so serverless apps often add a pooler |
| **Changing the schema** | Edit a config and deploy | Write and run a migration |
| **Related records** | Stored together, read without a join | Joined when read |
| **Copies of related data** | Updated a moment after a write | Not needed: a join always reads current data |
| **A new way to list records** | Add a [tag](/concepts/tags), a mutual or [search](/concepts/entities#search) to the config | Write a query, and often add an index |
| **Live totals** | Kept up to date as you write, then read as one record | Calculated when read, or kept up to date by your code |
| **One-off questions about your data** | SQL in [Athena](/concepts/analytics), on tables refreshed daily | SQL on live data |

## Secure by design

### No open database to attack

Bots scan the internet for database servers and guess their passwords. In 2024, [researchers at Border0](https://www.border0.com/blogs/help-my-postgres-database-was-compromised) described one that wiped PostgreSQL and MySQL databases and left a ransom note, often [within hours of a server being exposed](https://www.theregister.com/2024/01/17/extortion_bot_is_autopwning_postgresql/). Paying didn't help much, because the bot had saved only the first 20 rows of each table.

That attack needs a database port and a password to guess. DynamoDB has neither: [every request must be signed](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/network-isolation.html) with AWS credentials. You can't expose the table by mistake with a public subnet or a firewall rule.

A well-configured RDS database in a private network isn't open to this attack either. The difference is that with RDS you have to set that up and keep it that way.

### Every layer limits the damage

- **No SQL to inject.** Clients send field values and the [names of conditions](/concepts/entities#conditional-writes) you defined, never a query.
- **The browser never holds a key.** Your [proxy](/proxy) checks each user and adds the key on the server.
- **A key reaches only what you grant.** A leaked key for a reporting job can't delete orders if its [policy](/api-keys) only reads them.
- **No API route drops the table.** Clearing it through the API means deleting records one by one, with a key allowed to delete them.

### You can go back in time

SST turns on point-in-time recovery for the table Monorise creates. You can [restore it to any second in the last 35 days](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Point-in-time-recovery.html), or since the table was created if that's more recent. RDS offers up to 35 days too, but its retention depends on how you set it up.

A restore creates a new table, so the damaged one stays available to investigate. Turn on the new table's stream and TTL, then point Core at it with [`fromTableName`](/sst#analytics). Practise this on a test stage before you need it.

::: warning Not immune to ransom
Someone who steals powerful AWS credentials can still delete data, and may delete backups too. The same goes for an API key on the `full` policy, which can delete any record.

- Replace the [default API keys](/deploying#set-api-keys-required) on every shared stage.
- Give people and apps narrow, short-lived AWS access, and keep production in its own AWS account.
- Protect the production table from deletion, at the top of `run()` in `sst.config.ts`:

  ```ts
  if ($app.stage === 'production') {
    $transform(sst.aws.Dynamo, (args) => {
      args.deletionProtection = true;
    });
  }
  ```

- For data you can't lose, keep a copy in another account, for example with AWS Backup.
:::

## Less to build

Suppose you add orders to an app, connected to customers, with a live list in React:

| Step | RDS with an ORM | Monorise |
|---|---|---|
| Describe the data | Model, plus a migration | One entity config |
| Connect orders to customers | Foreign key or join table, plus queries | A mutual field in the config |
| Create, read, update, delete and list | Routes, or a tool that generates them | Included |
| Check input | A schema, kept in step with the model | The same config |
| Unique order numbers | Unique index, plus error handling | `uniqueFields` |
| Fetch and cache in React | Client code and a data-fetching library | `useMutuals`, `createEntity` |
| Show changes live | A WebSocket service and a way to detect changes | [`useEntityFeed`](/websocket#entity-feed) |
| Limit each app's access | Your own checks | An [API key policy](/api-keys) |

You still write the parts that are yours: business logic, sign-in and per-user rules.

## What becomes practical

You could build all of this on RDS, given enough time and extra services. With Monorise, it's a setting or already there.

### A whole backend for every branch and agent

Each developer, pull request or coding agent can have its own complete backend, and remove it an hour later. There's no database server to size, no network to set up and no migration to run. A dozen idle copies cost very little.

Aurora can get part of the way there: Aurora Serverless v2 pauses when idle, and [typically takes about 15 seconds to resume](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html). You'd still deploy the network, the API and the schema for each copy. See [Building with agents](/building-with-agents).

### Traffic spikes without running out of connections

Each running Lambda function that talks to a relational database holds a connection, and a database allows only so many. AWS [recommends RDS Proxy](https://docs.aws.amazon.com/lambda/latest/dg/services-rds.html) for functions that open many short connections. DynamoDB takes ordinary HTTPS requests, so there's no pool to size or run out of.

### Lists that stay fast as you grow

A customer's orders are stored together, so reading a page of them takes about the same time with a thousand orders in the table or a hundred million. In [one test run](/architecture#how-long-requests-take), half of all reads finished within 5.4 ms in the API function.

An indexed query in PostgreSQL is fast too. But a missing index or a large join can go unnoticed until the table grows, and Monorise's list reads never use either.

Search is the exception: use [indexed search](/concepts/entities#indexed-search-search) for large types, since the simpler `searchableFields` reads every record.

### New queries without redesigning the table

DynamoDB is known for making you plan every query before you create the table. Monorise takes that job over: you never design a key or an index. When a new screen needs a new list, you add it to the entity's config:

```ts
tags: [
  {
    name: 'status',
    processor: (order) => [
      { group: order.data.status, sortValue: order.data.placedAt },
    ],
  },
],
```

After a deploy, you can list pending orders by date, with an API route and a typed React hook. There's no table migration. Records that already exist join the list the next time they're updated, so [update them once](/faq#how-do-i-migrate-existing-data-when-schemas-change) if you need them all straight away.

### Live totals in a single read

A SQL total is worked out each time it's read, so it slows down as the table grows unless you store the result. With Monorise, you store it from the start: keep the total on an entity, and change it in the same transaction as the data.

```ts
import { coreService, transactional } from 'monorise/react';

await coreService.transaction([
  transactional.createEntity(Entity.ORDER, { storeId, amount }),
  transactional.adjustEntity(Entity.STORE, storeId, {
    orderCount: 1,
    revenue: amount,
  }),
]);
```

Both changes are saved or neither is, so the total always matches the orders written this way. A dashboard then reads one record, which took a [median of 5 ms](/architecture#how-long-requests-take) in the API function in our test run, however many orders there are.

You choose the totals when you design the entities. If one total changes many times a second, split it up, for example by store or by day, so that writes don't compete for the same record.

### Live updates that respect permissions

A saved change reaches the people viewing it without polling. Each connection gets only what its [ticket](/websocket#connecting) allows, down to [hiding single fields](/websocket#hiding-fields-from-a-connection).

### A full history without triggers

Turn on [analytics](/concepts/analytics), and every later change is kept with its state before and after. You can query the history with SQL in Athena, without adding load to your app's reads. Current-state tables refresh once a day.

## When to choose RDS instead

A relational database is the better choice when:

- **People need to ask anything of live data.** With SQL, an analyst can filter, join and total current records in ways nobody planned, without a deploy. Monorise handles the lists and totals you've configured, and Athena answers the rest from tables refreshed daily.
- **Lists must never lag.** Monorise updates tags and copies just after a write, usually within seconds. You can [read the latest write](/architecture#entity-endpoints) of an entity or a mutual, but not of a tag list.
- **You need strict foreign keys.** The database won't stop you from deleting a record that others refer to.
- **Very large changes must succeed or fail as one.** A transaction takes up to 100 changes, and fewer when they touch unique fields. Large batches that don't need that are fine: send them as separate writes.
- **Single records are large.** A record can hold up to 400 KB. Put files and long documents in S3.
- **You keep updating records with thousands of mutuals.** Each copy is another write that you pay for.
- **You need to leave AWS easily.** PostgreSQL and MySQL run almost anywhere.

You can also use both. Keep reporting or existing data in RDS, and reach it from [custom routes](/custom-routes).

## Other popular choices

| | Related records | Access from a browser | Live updates | When idle |
|---|---|---|---|---|
| **Monorise** | Mutuals, stored in both directions | Through your proxy, with policies and rules | Included, off by default | No database server to pay for |
| **RDS, Aurora** | SQL joins | Through an API you write | You build it | Instances are billed while running. Aurora Serverless v2 can pause |
| **Supabase** | SQL joins | Direct, protected by [row level security](https://supabase.com/docs/guides/database/postgres/row-level-security) rules you write | Included | Paid projects keep running. [Free ones pause](https://supabase.com/docs/guides/platform/free-project-pausing) after a week of low activity |
| **MongoDB Atlas** | Nested documents, or [`$lookup`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/lookup/) | Through an API you write | Change streams, which you connect to clients | Dedicated clusters are billed while running. [Free ones pause](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) after 30 days unused |
| **Firestore** | No joins in Standard edition | Direct, protected by [security rules](https://firebase.google.com/docs/firestore/security/get-started) you write | Included, with offline support on web and mobile | Billed by use |

Supabase and Firestore are the closest to Monorise, since they also give you an API and live updates.

- **Supabase** gives you full SQL. In return, you write migrations and security rules.
- **Firestore** works offline and has mobile SDKs, which Monorise doesn't. In return, you keep copies of related data up to date yourself.
- **Monorise** runs in your own AWS account, keeps those copies up to date for you, and takes its API, types and React hooks from one config.
