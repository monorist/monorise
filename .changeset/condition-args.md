---
"@monorise/base": minor
"@monorise/core": minor
"@monorise/react": minor
"@monorise/proxy": minor
"monorise": minor
---

Named conditions can take args from the client. Declare a condition as `{ args, where }`: `args` is a zod object, and `where` gets the parsed args after its usual arguments, `(data, args)` for an update or `(data, adjustments, args)` for an adjustment. The client sends `$condition: { name, args }`, and a transaction entry sends `condition: { name, args }`. A plain name still works.

```ts
updateConditions: {
  withinCapacity: {
    args: z.object({ max: z.number().int().min(0) }),
    where: (data, { max }) => ({ seatsTaken: { $lte: max } }),
  },
},
```

- Args are data. Only the condition's `where` turns them into an expression, so clients still can't send operators.
- Missing args are checked as `{}`, so a condition whose args are all optional also accepts its bare name.
- Args that fail the schema, and args sent to a condition that declares none, answer `400 INVALID_CONDITION`. A `$condition` that is neither a name nor `{ name, args }` answers `400 API_VALIDATION_ERROR`, as before.
- React: `editEntity` payloads and `adjustEntity`'s `condition` option take the object form, and `NamedCondition` is exported. `transactional.adjustEntity` takes its condition in a new options argument, `tx.adjustEntity(type, id, { credits: -1 }, { condition })`, because a `$condition` among the amounts couldn't be typed. A `$condition` there is still read.
- Proxy: an operation's `condition` is still the name. A condition sent with args also carries `conditionArgs`, as the client sent them, so rules can check them. A blank name, which Core refuses, now gives no condition, and neither does a condition on a transaction's `createEntity` entry, which Core ignores.
