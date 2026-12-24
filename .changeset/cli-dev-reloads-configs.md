---
"@monorise/cli": patch
"monorise": patch
---

`monorise dev` now picks up config edits without a restart. It loaded configs with `import()`, and Node caches an ES module for the life of the process, so after an edit the watcher regenerated from each config as it was at startup. Generated files and the relationship checks didn't change until `monorise dev` was restarted. Each generation now loads `monorise.config.ts`, the entity configs, and everything they import in a fresh tsx namespace, which it unregisters afterwards.

The watcher also watches the project files the configs import from outside the config directory, such as shared mutual configs and `monorise.config.ts`, so editing one regenerates too.
