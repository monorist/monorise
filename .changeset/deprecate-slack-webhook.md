---
"@monorise/sst": patch
"monorise": patch
---

`slackWebhook` on `MonoriseCore` is deprecated. It never did anything: nothing read it, so no alarm reached Slack through it, though the docs said it connected the alarm topic to Slack. Setting it now prints a warning at deploy. It stays in the type so apps that set it still compile, and will be removed in the next major version.

To receive Core's alarms, subscribe to `alarmTopic`: the SST docs' new "Getting alarms" section shows a function posting to a Slack webhook, and an email subscription.
