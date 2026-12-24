---
"@monorise/core": patch
"monorise": patch
---

An entity's `updatedAt` now follows commit order, so copies, relationship links and clients no longer keep a stale version.

**The bug.** A write took its `updatedAt` from its Lambda's clock when it started. A write that started earlier could commit later: after a slower path (a strongly consistent read, a transaction moving unique values), or on a Lambda whose clock ran behind. The main item took its older stamp, and its `updatedAt` went backwards. Everything that keeps only the newer stamp then kept the version before it, until the entity changed again:

- the replicator's copies (list, tag, unique-value, email and relationship copies), refreshed only with a later stamp;
- relationship links, since the relationship processor uses the stamp as its event version;
- clients' newer-copy checks.

For example, a record published right after another write stayed listed as a draft.

**The fix.** Every write to an entity's main item (update, adjust, upsert, and a transaction's update and adjust) now adds `attribute_not_exists(updatedAt) OR updatedAt < :stamp` to its condition, and asks for the stored item when a condition fails. A write that lost only on its stamp stamps 1ms past the stored one and writes again; a transaction runs again. After three new stamps it answers the usual retryable conflict. Stored stamps rise in commit order, so every existing comparison agrees with it, with no change to stored data. Creates, which have no stored stamp, are unchanged.
