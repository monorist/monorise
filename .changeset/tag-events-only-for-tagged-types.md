---
"@monorise/core": patch
"@monorise/sst": patch
"monorise": patch
---

The tag processor no longer runs for entity types without tags. Every create and update of any entity used to go through its queue and invoke it, just for it to find nothing to do.

`entity-created` and `entity-updated` events now carry `hasTags`, and the tag processor's rule skips those with `hasTags: false`. An event without it, such as one your own code publishes, is still delivered. Other rules on the bus aren't affected.
