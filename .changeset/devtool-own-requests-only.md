---
"@monorise/cli": patch
"monorise": patch
---

The devtool now answers only its own page and local programs. A request from another website, from another local app's page, or under a hostname other than `127.0.0.1` or `localhost` gets 403, so a site open in the same browser can't use the stage the devtool is connected to. A malformed URL gets 400 instead of stopping the devtool.
