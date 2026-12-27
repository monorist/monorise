# Building with agents

The best way to build with Monorise is to give every task its own git worktree and its own stage. An agent changes the config, deploys a real backend, tests it end to end, and removes it. Nothing is shared, so many agents can do this at once.

## Why it works

- **A stage is a complete backend.** Each has its own table, API, event bus and processors, so one agent's test data and broken deploy can't affect another's.
- **There's nothing to set up.** A new stage works at once with the default API keys. See [API keys](#api-keys) for when that's safe.
- **An idle stage costs very little.** With the settings below, nothing polls and no alarms are billed.
- **There's little code to get wrong.** The agent describes an entity in one file, and Monorise provides the API, relationships, types and React hooks.

## Set up your project once

### Make stages cheap and disposable

```ts
// sst.config.ts
export default $config({
  app(input) {
    return {
      name: 'shop',
      home: 'aws',
      removal: input?.stage === 'production' ? 'retain' : 'remove',
      protect: input?.stage === 'production',
    };
  },
  async run() {
    const { monorise } = await import('monorise/sst');
    const isProduction = $app.stage === 'production';

    const { api } = new monorise.module.Core('core', {
      eventDelivery: isProduction ? 'queue' : 'direct', // no idle queue polling
      alarms: isProduction,
    });

    // Your frontend and other resources…

    return { api: api.url }; // SST writes this to .sst/outputs.json
  },
});
```

`removal: 'remove'` matters: SST's default keeps the table after a stage is removed.

If your tests only call the API, skip the frontend on test stages so they deploy faster. Leave analytics off there too, because its storage is kept when a stage is removed.

### Add one command that does everything

An agent should be able to run the whole cycle with one command, and never leave a stage behind:

```bash
#!/usr/bin/env bash
# scripts/e2e.sh [name]: deploy a stage, test it, remove it
set -euo pipefail

stage="e2e-${1:-$(openssl rand -hex 3)}"

cleanup() {
  if [ "${KEEP_STAGE:-}" = 1 ]; then
    echo "Kept $stage. Remove it with: npx sst remove --stage $stage"
  else
    npx sst remove --stage "$stage"
  fi
}
trap cleanup EXIT

npx monorise build
npx sst deploy --stage "$stage"
npm run test:e2e
```

The script always adds `e2e-` to the name, so it can't deploy to or remove a shared stage. `KEEP_STAGE=1` leaves the stage up, so you can look into a failure.

### Tell your agents

Agents follow what's written in the repository. Add this to your `AGENTS.md` or `CLAUDE.md`:

```md
## Monorise

- Work in your own git worktree. Never share a checkout with another task.
- Entities are in `monorise/configs`, one per file. Don't write CRUD routes:
  Monorise provides them. Use custom routes only for business logic.
- Never edit `.monorise/`. Run `npx monorise build` after changing a config.
- Test against real AWS with `scripts/e2e.sh <short-name>`.
- Always pass `--stage` to `sst`. Never use a stage you didn't create.
- Lists, tags and relationships update a moment after a write. In tests,
  retry until the value appears. Don't add fixed sleeps.
```

## The workflow

1. **Split the work by entity or feature.** Two agents editing the same config file will meet in a merge conflict.
2. **Create a worktree for each task**, and install dependencies in it:

   ```bash
   git worktree add ../shop-refunds -b feat/refunds
   cd ../shop-refunds && npm ci
   ```

3. **The agent changes configs, routes and UI,** then runs `npx monorise build`. The build checks relationships and API key policies.
4. **The agent runs `scripts/e2e.sh refunds`.** It reads the failures, fixes them and runs it again.
5. **Review and merge.** Run the same script in CI for each pull request, so what you merge has passed on a clean stage.

Any number of these can run at the same time:

```bash
(cd ../shop-refunds && scripts/e2e.sh refunds) &
(cd ../shop-coupons && scripts/e2e.sh coupons) &
(cd ../shop-search  && scripts/e2e.sh search) &
wait
```

To look at an agent's data yourself, run `npx monorise devtool --stage e2e-refunds` while its stage is up. Give each devtool its own `--port` if you open several.

::: warning One worktree per stage
Don't run two stages from one checkout. They would overwrite each other's `.monorise/` and `.sst/outputs.json`.

Always pass `--stage`, too. Without it, SST uses your username, so two worktrees would share one personal stage.
:::

## Writing the tests

Relationships, tags and copies are updated by events, a moment after a write. That's the main cause of flaky tests, and it has two fixes:

- **To read what you just wrote,** add `?latest=true` to a read by ID, by unique field or of a relationship.
- **To check something an event updates,** such as a tag list or a new relationship, retry until it appears.

```ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { api } = JSON.parse(readFileSync('.sst/outputs.json', 'utf8'));

const core = (path: string, method = 'GET', body?: unknown) =>
  fetch(`${api}/core${path}`, {
    method,
    headers: {
      'x-api-key': process.env.E2E_API_KEY ?? 'secret1',
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

// Retries until the check passes, or throws its last error.
async function eventually(check: () => Promise<void>, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

test('a renamed user is found by email', async () => {
  const email = `${randomUUID()}@example.com`; // unique, so tests can overlap
  const created = await core('/entity/user', 'POST', { displayName: 'Ann', email });
  assert.equal(created.status, 200);
  const { entityId } = await created.json();

  await core(`/entity/user/${entityId}`, 'PATCH', { displayName: 'Anna' });

  // The entity itself: the latest write
  const latest = await core(`/entity/user/${entityId}?latest=true`);
  assert.equal((await latest.json()).data.displayName, 'Anna');

  // Its copy under the unique email: updated a moment later
  await eventually(async () => {
    const found = await core(`/entity/user/unique/email/${encodeURIComponent(email)}`);
    assert.equal((await found.json()).data.displayName, 'Anna');
  });
});
```

Give each test its own data, as above, and test files can also run in parallel within one stage.

When a run ends, check that the dead-letter queues, named `<app>-<stage>-core-…-dlq`, are empty. A message there means an event failed, even if every test passed.

## API keys

New stages accept `secret1` and `secret2`, so an agent can start without configuring anything. Those keys are public, and every stage is on the internet. **Use them only on stages with throwaway data.**

To give every new stage private keys without any setup per stage, [set fallback values once](/deploying#automatically-created-stages), and pass the same key to your tests as `E2E_API_KEY`.

When an agent needs a shared stage, give it a key of its own. A read-only policy lets it investigate without changing anything:

```ts
// monorise/api-keys.ts
export default defineApiKeyPolicies({
  'agent-read': 'read',
});
```

An API key limits what goes through the API. It doesn't limit AWS: an agent that can deploy a stage has whatever access its AWS credentials allow. Keep test stages in a separate AWS account from production.

## Running many stages

- **Keep names short.** AWS allows 64 characters for a function name, and Core's look like `shop-e2e-refunds-core-mutual-processor`. With `core` as the ID, keep the app and stage names to about 40 characters together. Don't use whole branch names.
- **Check your AWS quotas.** Every stage adds an EventBridge bus and at least five Lambda functions, each with an IAM role. Lambda's concurrency limit is shared by the whole account and region, and is lower on new accounts.
- **Clean up what's left over.** A killed process can't remove its stage. In CI, also remove the stage when the pull request closes.
- **Test upgrades on a stage with data.** A new stage starts empty, so it won't show you how a deploy treats existing records.
