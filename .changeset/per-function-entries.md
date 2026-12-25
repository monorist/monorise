---
"@monorise/core": minor
"@monorise/cli": minor
"@monorise/sst": minor
"monorise": minor
---

Each Lambda function now bundles only what it runs. Before, every function's bundle carried every handler: the API's routes, every processor, and the analytics SDK clients (S3, Lambda, Athena, Firehose), even with analytics off.

- **Core** has an entry point per function, `@monorise/core/handlers/*` (`monorise/core/handlers/*`), built with code splitting. Each builds the same handler as `CoreFactory`, from the same config. The replication processor no longer imports the search reindex's Lambda client.
- **The CLI** generates `.monorise/handlers/<function>.ts`, one per function, each importing only its own Core entry. `.monorise/handle.ts` is generated as before, for code that points at it.
- **`MonoriseCore`** points each function at its own entry.

Measured on an example project, minified as SST bundles it: the API, processor and WebSocket functions went from 1,030 KB each to 700–770 KB, and analytics functions to 285–600 KB. Module load time on Node 22 dropped from 50 ms to 34–38 ms (measured on a Mac, not on Lambda).

Core is marked side-effect free (`"sideEffects": false`), so this holds even when your custom routes import values such as `requires` or `StandardError` from Core's root: the bundler drops the processors only the root re-exports. Core's `exports` keep `require('@monorise/core')` and `@monorise/core/dist/*` working.

**Upgrading:**
- Upgrade `@monorise/core`, `@monorise/cli` and `@monorise/sst` together (the combined `monorise` package does): the new `MonoriseCore` points at files only the new CLI writes, and those import entries only the new Core has.
- Run `monorise build` (or `monorise dev`) before deploying, so `.monorise/handlers/` exists.
