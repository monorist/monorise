---
"@monorise/sst": patch
"monorise": patch
---

The replication processor's dead-letter queue has a CloudWatch alarm, like Core's other dead-letter queues. It goes off when a change couldn't be copied after every retry, and is sent to `alarmTopic`. AWS bills it as one more alarm per stage; `alarms: false` leaves it out with the rest.
