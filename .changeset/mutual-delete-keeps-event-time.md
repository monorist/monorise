---
"@monorise/core": patch
"monorise": patch
---

A relationship removed by one update of a field and added back by the next is no longer lost when the two run close together. The removal was recorded at the time it ran rather than the time of its update, so a newer update already waiting looked older than it, and its relationship was silently not created. Older updates, and those older than a direct `deleteMutual`, still can't bring a removed relationship back.
