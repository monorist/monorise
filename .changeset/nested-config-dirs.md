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
files, and a file in `configDir` without a default-exported entity config now
fails with an error that says so.
