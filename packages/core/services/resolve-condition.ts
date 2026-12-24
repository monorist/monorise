import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type {
  AdjustmentCondition,
  ConditionArgsSchema,
  NamedCondition,
  UpdateCondition,
  WhereConditions,
} from '@monorise/base';
import { buildConditionExpression } from '../data/utils/build-condition-expression';
import { StandardError, StandardErrorCode } from '../errors/standard-error';

type ConditionExpressionResult = {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
};

/**
 * True when `value` is a condition name, or `{ name, args }` with a name: the
 * shapes a client may send as `$condition` or a transaction's `condition`.
 */
export function isNamedCondition(value: unknown): value is NamedCondition {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const { name } = value as { name?: unknown };
  return typeof name === 'string' && name.trim().length > 0;
}

function toNameAndArgs(condition: NamedCondition): {
  name: string;
  args: unknown;
} {
  if (!isNamedCondition(condition)) {
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      'A condition must be a condition name, or { name, args }',
    );
  }
  return typeof condition === 'string'
    ? { name: condition, args: undefined }
    : { name: condition.name, args: condition.args };
}

// A static WhereConditions object never holds a function, so a `where`
// function marks the `{ args, where }` form.
function takesArgs<C extends AdjustmentCondition | UpdateCondition>(
  condition: C,
): condition is Extract<C, { where: unknown }> {
  return (
    typeof condition === 'object' &&
    condition !== null &&
    typeof (condition as { where?: unknown }).where === 'function'
  );
}

/**
 * Checks the client's args against the condition's schema. Args are data:
 * only the condition's own `where` turns them into an expression, so a client
 * can never send operators.
 */
function parseArgs(
  kind: 'update' | 'adjustment',
  name: string,
  condition: { args: ConditionArgsSchema },
  args: unknown,
): Record<string, unknown> {
  if (typeof condition.args?.safeParse !== 'function') {
    throw new Error(
      `[monorise] ${kind} condition '${name}' has a 'where' function but no zod 'args' schema`,
    );
  }
  // No args reads as no values, so a schema whose fields are all optional
  // accepts a bare name.
  const parsed = condition.args.safeParse(args === undefined ? {} : args);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message,
      )
      .join('; ');
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      `Invalid args for ${kind} condition '${name}': ${issues}`,
    );
  }
  return parsed.data;
}

function refuseArgs(
  kind: 'update' | 'adjustment',
  name: string,
  args: unknown,
) {
  if (args !== undefined) {
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      `The ${kind} condition '${name}' takes no args`,
    );
  }
}

export async function resolveAdjustmentCondition({
  condition: requested,
  conditions,
  adjustments,
  getEntityData,
}: {
  condition: NamedCondition;
  conditions: Record<string, AdjustmentCondition>;
  adjustments: Record<string, number>;
  getEntityData: () => Promise<Record<string, unknown>>;
}): Promise<ConditionExpressionResult> {
  const { name, args } = toNameAndArgs(requested);
  if (!Object.hasOwn(conditions, name)) {
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      `Unknown adjustment condition: '${name}'`,
    );
  }
  const condition = conditions[name];

  let resolved: WhereConditions;

  if (takesArgs(condition)) {
    const parsedArgs = parseArgs('adjustment', name, condition, args);
    const data = await getEntityData();
    resolved = condition.where(data, adjustments, parsedArgs);
  } else if (typeof condition === 'function') {
    refuseArgs('adjustment', name, args);
    const data = await getEntityData();
    resolved = condition(data, adjustments);
  } else {
    refuseArgs('adjustment', name, args);
    resolved = condition;
  }

  return buildConditionExpression(resolved);
}

export async function resolveUpdateCondition({
  condition: requested,
  conditions,
  getEntityData,
}: {
  condition: NamedCondition;
  conditions: Record<string, UpdateCondition>;
  getEntityData: () => Promise<Record<string, unknown>>;
}): Promise<ConditionExpressionResult> {
  const { name, args } = toNameAndArgs(requested);
  if (!Object.hasOwn(conditions, name)) {
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      `Unknown update condition: '${name}'`,
    );
  }
  const condition = conditions[name];

  let resolved: WhereConditions;

  if (takesArgs(condition)) {
    const parsedArgs = parseArgs('update', name, condition, args);
    const data = await getEntityData();
    resolved = condition.where(data, parsedArgs);
  } else if (typeof condition === 'function') {
    refuseArgs('update', name, args);
    const data = await getEntityData();
    resolved = condition(data);
  } else {
    refuseArgs('update', name, args);
    resolved = condition;
  }

  return buildConditionExpression(resolved);
}

type LegacyConstraint = {
  min?: number;
  max?: number;
  minField?: string;
  maxField?: string;
};

const warnedOnce = new Set<string>();
const deprecationWarnOnce = (key: string, message: string) => {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  console.warn(message);
};

/**
 * The condition the deprecated `adjustmentConstraints` put on an adjustment:
 * each adjusted field stays within its `min`/`max`, or the value of its
 * `minField`/`maxField` on the entity (read only when one is set). Undefined
 * when nothing applies. The standalone adjust and a transaction's adjust both
 * use it, so they refuse the same adjustments.
 *
 * @deprecated Use `adjustmentConditions`.
 */
export async function resolveLegacyAdjustmentConstraints({
  constraints,
  adjustments,
  getEntityData,
}: {
  constraints: Record<string, LegacyConstraint>;
  adjustments: Record<string, number>;
  getEntityData: () => Promise<Record<string, unknown>>;
}): Promise<ConditionExpressionResult | undefined> {
  deprecationWarnOnce(
    'adjustmentConstraints',
    '[monorise] adjustmentConstraints is deprecated. Use adjustmentConditions instead.',
  );

  const hasDynamicFields = Object.values(constraints).some(
    (c) => c.minField || c.maxField,
  );
  const data = hasDynamicFields ? await getEntityData() : {};

  const conditionParts: string[] = [];
  const names: Record<string, string> = { '#data': 'data' };
  const values: Record<string, unknown> = {};

  for (const [field, constraint] of Object.entries(constraints)) {
    const delta = adjustments[field];
    if (delta === undefined) continue;
    const min = constraint.minField
      ? ((data[constraint.minField] as number | undefined) ?? 0)
      : constraint.min;
    const max = constraint.maxField
      ? ((data[constraint.maxField] as number | undefined) ??
        Number.MAX_SAFE_INTEGER)
      : constraint.max;
    const namePlaceholder = `#where_${field}`;
    const fieldRef = `#data.${namePlaceholder}`;

    if (min !== undefined && delta < 0) {
      const valKey = `:where_${field}_min_threshold`;
      names[namePlaceholder] = field;
      conditionParts.push(`${fieldRef} >= ${valKey}`);
      values[valKey] = min - delta;
    }
    if (max !== undefined && delta > 0) {
      const valKey = `:where_${field}_max_threshold`;
      names[namePlaceholder] = field;
      conditionParts.push(`${fieldRef} <= ${valKey}`);
      values[valKey] = max - delta;
    }
  }

  if (conditionParts.length === 0) return undefined;

  return {
    ConditionExpression: conditionParts.join(' AND '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: marshall(values) as Record<
      string,
      AttributeValue
    >,
  };
}
