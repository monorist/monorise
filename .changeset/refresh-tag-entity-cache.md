---
"@monorise/react": patch
"monorise": patch
---

Tag refresh reloads from the first page and resets pagination; loading more still appends. Matching entities just created by the same client can appear on a first read while the tag index catches up.
