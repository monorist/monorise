# Deploying

## Local development

For local development, monorise sets up default API keys automatically — no configuration needed:

```bash
npx sst dev
```

The default keys are `secret1` and `secret2`. They're public, so **set your own before deploying to any shared environment**. Only a stage that holds nothing but throwaway data, such as a short-lived e2e stage, can stay on them: see [Set API keys](#set-api-keys-required).

## Deploy to dev / production

Deploy to a specific stage:

```bash
npx sst deploy --stage dev
npx sst deploy --stage production
```

### Set API keys (required)

Before your first deployment to a shared environment, set the API key secrets:

```bash
# API Gateway accepts these keys (array for key rotation)
npx sst secret set API_KEYS '["your-secure-key-here"]' --stage dev
npx sst secret set API_KEYS '["your-secure-key-here"]' --stage production

# Backend proxy attaches this selected key to each Core API request
npx sst secret set X_API_KEY 'your-secure-key-here' --stage dev
npx sst secret set X_API_KEY 'your-secure-key-here' --stage production

# Required whenever analytics.queryApi is enabled
npx sst secret set ANALYTICS_API_KEYS '["your-analytics-key-here"]' --stage dev
npx sst secret set ANALYTICS_API_KEYS '["your-analytics-key-here"]' --stage production
```

Then deploy each stage. Functions get these secrets when they're deployed, so **a new or changed secret takes effect only after the next `npx sst deploy`**. A running `sst dev` applies it to its own stage by itself.

`API_KEYS` is the rotatable allow-list used by Monorise Core to verify requests. `X_API_KEY` is one selected key held by your backend proxy and attached to requests as the `x-api-key` header. It must match one entry in `API_KEYS`.

Every key in the array gets full access. To give keys narrower access, such as read-only or limited to some entities and fields, use the object form, which maps [API key policies](/api-keys) to keys:

```bash
npx sst secret set API_KEYS '{"full":["proxy-key"],"reporting":["reporting-key"]}' --stage production
```

When `analytics.queryApi` is enabled, `ANALYTICS_API_KEYS` is its separate rotatable allow-list. Its development defaults are public and exist only for local setup; set strong, unique values before deploying to every shared stage.

::: danger
The default API keys (`secret1`, `secret2`) are public knowledge. Anyone who knows them can read and write to your database. Always set strong, unique keys for dev and production.

A stage uses its own `API_KEYS` if set, otherwise the [fallback value](#automatically-created-stages) if there is one, otherwise these defaults. Whichever applies replaces the others entirely.

Every stage is reachable from the internet, including the one `npx sst dev` runs, which has a real API and table in your AWS account. So keep only throwaway data in a stage on the default keys, never a copy of production data. Even then, anyone can write to its table and add to your AWS bill.
:::

### Automatically created stages

For stages created automatically, such as one per pull request or e2e run, set fallback values once. Every stage without its own value then uses them instead of the public defaults:

```bash
npx sst secret set API_KEYS '["your-test-key-here"]' --fallback
npx sst secret set X_API_KEY 'your-test-key-here' --fallback

# If analytics.queryApi is enabled
npx sst secret set ANALYTICS_API_KEYS '["your-analytics-test-key-here"]' --fallback
```

Set `API_KEYS` and `X_API_KEY` together, so the proxy's key stays one the API accepts. Use different keys from production's, since every stage without its own shares them.

Without a fallback these stages still run, with no setup, on the default keys. That's fine for throwaway data only.

### Key rotation without downtime

`API_KEYS` is an array, which means you can rotate keys without downtime. Deploy after each step: until you do, the stage keeps the previous keys, so a key you removed still works.

1. **Add the new key** alongside the old one. With policies, add it under the same policy, e.g. `{"full":["old-key","new-key"]}`:
   ```bash
   npx sst secret set API_KEYS '["old-key", "new-key"]' --stage production
   npx sst deploy --stage production
   ```

2. **Switch the backend proxy** to the new key:
   ```bash
   npx sst secret set X_API_KEY 'new-key' --stage production
   npx sst deploy --stage production
   ```

3. **Remove the old key** once all services have switched:
   ```bash
   npx sst secret set API_KEYS '["new-key"]' --stage production
   npx sst deploy --stage production
   ```

At no point is there a moment where requests are rejected — both keys are valid during the transition.

## SST stage strategy

SST stages let you run completely isolated environments from a single codebase. Each stage gets its own DynamoDB table, API Gateway, EventBridge bus, and processors.

```bash
npx sst deploy --stage dev        # dev environment
npx sst deploy --stage test       # e2e test environment
npx sst deploy --stage staging    # staging environment
npx sst deploy --stage production # production environment
```

Each stage has its own data and backend, so you can run one per developer, branch or agent at the same time. See [Building with agents](/building-with-agents) for a script that deploys a stage, tests it and removes it.

Each stage has its own `API_KEYS` allow-list and `X_API_KEY` proxy secret, so keys you set for one stage don't work on another. Stages where you haven't set them share the [fallback values](#automatically-created-stages) if you set any, otherwise the public [default keys](#set-api-keys-required).

## Smaller function bundles

SST's docs say it minifies functions by default, but as of 4.17 it only does when `nodejs.minify` is set. To minify your Node.js functions, Core's included, set it at the top of `run()`:

```ts
$transform(sst.aws.Function, (args) => {
  if (args.python) return;
  args.nodejs = $output(args.nodejs).apply((nodejs) => ({
    minify: true,
    ...nodejs,
  }));
});
```

This follows SST's source and hasn't been tried on a deployed stage, so check a function's size after the first deploy. Leave out functions that don't run on Node.js, as the Python check does. Minifying shortens class and function names, so check that your code doesn't rely on them, for example by comparing `error.constructor.name`. Stack traces are harder to read too, and logged errors lose their class names, though Core's keep their `code`.

## Debug logging

Core can trace mutual reads and writes in detail, including their payloads. Those traces are off by default, so they stay out of your logs. To turn them on for a stage, set `MONORISE_DEBUG` on its functions, for example with SST's `$transform` at the top of `run()`:

```ts
if ($app.stage !== 'production') {
  $transform(sst.aws.Function, (args) => {
    args.environment = { ...args.environment, MONORISE_DEBUG: 'true' };
  });
}
```

Internal server errors are always logged, with or without the flag. They name the records involved by ID, with field names, error messages and codes. The fields' values appear only with the flag on, as their type otherwise: `"email": "[string]"`. A request's path shows its route, with only IDs and names filled in. Messages of errors your own code throws are logged as they are, so keep values out of them.

One line always carries values: `[monorise] EVENT_NOT_SENT` holds the event's whole payload, since it's the only copy left to send again. Give the log groups of Core's functions a retention and access that suit the data you store.
