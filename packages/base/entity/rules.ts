import type * as z from 'zod';
import type { AnyEntity, Rule, RuleOperation } from './define';

/** A rule's refusal, in the shape of a zod issue. */
export type RuleIssue = {
  code: 'custom';
  message: string;
  path: PropertyKey[];
  params: {
    /** The rule's name. */
    rule: string;
  };
};

type Values = Record<string, unknown>;

const appliesTo = (rule: Rule, operation: RuleOperation) =>
  !rule.on || rule.on.includes(operation);

const pick = (values: Values, fields: readonly PropertyKey[]) =>
  Object.fromEntries(
    fields.map((field) => [field, values[field as string]]),
  ) as Values;

/**
 * @description Runs an entity's rules on the values a write would store, and
 * returns what they refuse.
 *
 * A rule that throws refuses the write too: whether it holds is unknown.
 * `onThrow` gets the error, to log it.
 *
 * @internal For Core.
 */
export function checkRules(
  entity: AnyEntity,
  operation: RuleOperation,
  values: {
    /** The stored values. None on create. */
    prev?: Values;
    /** The values after the write. */
    next: Values;
  },
  options: {
    /** The rules to run. Defaults to all that apply to the operation. */
    rules?: readonly string[];
    onThrow?: (rule: string, error: unknown) => void;
  } = {},
): RuleIssue[] {
  const rules = entity.rules as Record<string, Rule>;
  const issues: RuleIssue[] = [];
  for (const name of options.rules ?? Object.keys(rules)) {
    const rule = rules[name];
    if (!appliesTo(rule, operation)) continue;

    let holds = false;
    try {
      const next = pick(values.next, rule.fields);
      const result: unknown = rule.check
        ? rule.check(next)
        : rule.change({
            next,
            ...(values.prev && { prev: pick(values.prev, rule.fields) }),
          });
      // A promise is truthy whatever it resolves to.
      if (result instanceof Promise) throw new Error("A rule can't be async");
      holds = !!result;
    } catch (error) {
      options.onThrow?.(name, error);
    }
    if (!holds) {
      issues.push({
        code: 'custom',
        message: rule.message,
        path: [rule.path ?? rule.fields[rule.fields.length - 1]],
        params: { rule: name },
      });
    }
  }
  return issues;
}

export type ChangePlan = {
  /** The rules the change touches. */
  rules: string[];
  /**
   * The stored fields those rules read. When there are any, the write must
   * read the entity, and hold only while they keep the values it read.
   */
  needs: string[];
};

/**
 * @description Which rules a change to an entity touches, and which stored
 * fields checking them takes. A change that touches no rule needs no read.
 *
 * @internal For Core.
 */
export function planChange(
  entity: AnyEntity,
  operation: 'update' | 'adjust',
  /** The fields the change writes. */
  changed: readonly string[],
): ChangePlan {
  const written = new Set<PropertyKey>(changed);
  const plan: string[] = [];
  const needs = new Set<string>();
  for (const [name, rule] of Object.entries(
    entity.rules as Record<string, Rule>,
  )) {
    if (
      !appliesTo(rule, operation) ||
      !rule.fields.some((field) => written.has(field))
    ) {
      continue;
    }
    plan.push(name);
    for (const field of rule.fields) {
      // An adjustment's result depends on the stored value it adds to.
      if (rule.change || operation === 'adjust' || !written.has(field)) {
        needs.add(field as string);
      }
    }
  }
  return { rules: plan, needs: [...needs] };
}

/**
 * @description Adds an entity's rules to a form's schema, usually a `.pick()`
 * of the entity's stored schema: each rule whose fields the form all has.
 */
export function withRules<S extends z.ZodObject>(
  entity: AnyEntity,
  schema: S,
  operation: 'create' | 'update' = 'create',
): S {
  const covered = Object.entries(entity.rules as Record<string, Rule>)
    .filter(
      ([, rule]) =>
        // A form has no stored values to compare with.
        (rule.check || operation === 'create') &&
        rule.fields.every((field) =>
          Object.keys(schema.shape).includes(String(field)),
        ),
    )
    .map(([name]) => name);

  return schema.check((ctx) => {
    for (const issue of checkRules(
      entity,
      operation,
      { next: ctx.value as Values },
      { rules: covered },
    )) {
      ctx.issues.push({ ...issue, input: ctx.value });
    }
  }) as S;
}
