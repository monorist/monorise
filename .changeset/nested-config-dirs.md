---
"@monorise/cli": minor
"monorise": minor
---

Load entity configs from subdirectories of `configDir`, so related entities
can be grouped, e.g. `monorise/configs/payment/order.ts`. `monorise dev`,
`monorise build` and `monorise devtool` all pick them up. Files named
`index.ts` and anything starting with `.` are skipped at every level. Generated
imports are named after the entity rather than the file, so files in different
directories can share a file name. A duplicate entity name now reports both
files.

**Behaviour change:** before, only the files directly in `configDir` were
loaded, so a subdirectory could hold shared schemas or helpers. Now every `.ts`
file at any depth (except `index.ts`) must default export an entity config, and
`monorise build`/`dev` fails on one that doesn't, naming it. Move shared modules
outside `configDir` before upgrading.

Also fixed: an entity named like a reserved word or a name the generated file
declares (`class`, `new`, `default`, `config`, `z`) generated invalid code; the
generated import names now end in `Config`. A symlinked config file whose target
is missing now fails with an error that names the link, instead of `ENOENT`.
