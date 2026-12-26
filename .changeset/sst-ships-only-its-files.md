---
"@monorise/sst": patch
"@monorise/react": patch
"@monorise/cli": patch
"monorise": patch
---

The packages no longer ship files that aren't theirs. `@monorise/sst` and `monorise` included about 384 generated files of SST's own source types, and the types of Monorise's tests and build config.

`QFunction.subscribe` now declares its return type from your app's SST, as `ReturnType<sst.aws.Bus['subscribe']>` or that of `subscribeQueue`. It used to refer to the files that are gone.

`@monorise/cli`'s `main` and `types` point to files that exist.
