---
"@monorise/cli": patch
"monorise": patch
---

`monorise build` and `monorise dev` now run the mutual config checks and generate the `MutualDataMapping` types. The shipped CLI had its own copy of the config generator without them. The checks and types existed only in a second copy the CLI didn't use. There is now one generator:

- A build fails when two different mutual configs are wired for the same entity pair, when a mutual's declared `entities` don't match how it's wired, or when a hand-built mutual config sets `asEntity` with a missing or independent `mutualDataSchema`.
- `.monorise/config.ts` declares `MutualDataMapping`, so `mutualData` is typed per entity pair. It's declared only for the React package the project installs (`monorise/react` or `@monorise/react`), as the base types already are.

**A project with conflicting mutual configs for one pair now fails to build.** Before, the build passed. Use the same `createMutualConfig` instance on both sides.
