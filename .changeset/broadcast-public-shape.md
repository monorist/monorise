---
"@monorise/core": patch
"monorise": patch
---

WebSocket events now carry a record as the HTTP API returns it. A broadcast sent the whole unmarshalled stream image as `payload.data`. That included the item's keys and index attributes (`PK`, `SK`, `R1PK`, `R2PK`…) and, for a relationship, `byData`, its copy of the other side's data. It now sends the entity's or relationship's public fields, the same `toJSON()` the HTTP API returns. The fields clients use (`entityType`, `entityId`, `data`, `mutualData`, the timestamps) are unchanged.
