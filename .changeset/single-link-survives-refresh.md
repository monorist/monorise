---
"@monorise/react": patch
"monorise": patch
---

`useMutual` no longer goes blank for a moment, then requests its relationship again, each time the relationship list refreshes. `useMutual` and `useMutuals` share one list in the store, and a refresh replaced it with page one, so a relationship on a later page (item 30 of a list read 20 at a time, say) dropped out of it. A relationship read on its own, by `useMutual` or `getMutual`, in the browser or on the server, now stays through a refresh of page one. It drops out once the server shows it's gone: the refresh read the whole list (no `lastKey`) and it isn't there, a later read of it answers `404`, or it was deleted, by this client or a live update. Relationships loaded only by list pages work as before: a refresh shows page one, and pages loaded with `listMore()` drop out.
