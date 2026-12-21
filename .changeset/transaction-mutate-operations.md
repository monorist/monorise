---
"@monorise/react": minor
"monorise": minor
---

`useExecuteTransaction`'s `mutate` takes operations: `mutate(operations, opts?)`. A submit handler can now build them from the values it was just given, instead of the hook sending the operations from its last render. `mutate(opts?)` still sends the hook's own operations, and the hook's operations are now optional: `useExecuteTransaction()`.

A call's loading state and errors show on the hook that made it, whatever operations it sent. A hook with operations keys its state by them, as before. A hook without them keys it by a key of its own, exposed as `requestKey`, and drops an error stored under that key when it unmounts, or when a call still running then fails.
