---
"@monorise/react": patch
"monorise": patch
---

`useMutual` no longer goes blank for a moment, then requests its relationship again, each time the relationship list refreshes. `useMutual` and `useMutuals` shared one list in the store, and a refresh replaced it with page one, so a relationship on a later page (item 30 of a list read 20 at a time, say) dropped out of it.

A relationship read on its own, by `useMutual` or `getMutual`, in the browser or on the server, is now kept beside the list under its own key, not in the list. `useMutuals` shows only what its pages read, in their order, and `listMore()` pages still drop out on refresh. While a `useMutual` is mounted, a refresh of page one keeps its relationship, even one that moved to a later page. It goes once the server shows it's gone: the refresh read the whole list (no `lastKey`) and it isn't there, a read of it answers `404`, or the relationship or its entity was deleted, by this client or a live update. Once no `useMutual` shows it, the next refresh of page one drops it. A relationship kept this way has its own read time for `refetchAfterMs`: reading the list doesn't count.
