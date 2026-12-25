import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import { StandardError, StandardErrorCode } from '../errors/standard-error';

type ConditionExpression = {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
};

// The parts of a zod schema read here. Read by name rather than instanceof,
// since a project can bundle its own copy of zod.
type SchemaDef = {
  typeName?: string;
  innerType?: Schema;
  schema?: Schema;
  type?: Schema;
  unknownKeys?: string;
  catchall?: Schema;
  checks?: { kind: string; value?: number; inclusive?: boolean }[];
};
type Schema = { _def?: SchemaDef; shape?: Record<string, Schema> };

const WRAPPERS = new Set([
  'ZodOptional',
  'ZodNullable',
  'ZodDefault',
  'ZodCatch',
  'ZodReadonly',
  'ZodBranded',
  'ZodEffects',
]);

// Types that never hold a number. Any other, such as a union, may.
const NOT_NUMBERS = new Set([
  'ZodString',
  'ZodBoolean',
  'ZodBigInt',
  'ZodDate',
  'ZodEnum',
  'ZodObject',
  'ZodArray',
  'ZodTuple',
  'ZodRecord',
  'ZodMap',
  'ZodSet',
  'ZodNull',
  'ZodUndefined',
  'ZodNever',
]);

const unwrap = (schema: Schema): Schema => {
  let current = schema;
  while (WRAPPERS.has(current._def?.typeName ?? '')) {
    const inner =
      current._def?.innerType ?? current._def?.schema ?? current._def?.type;
    if (!inner) break;
    current = inner;
  }
  return current;
};

const acceptsUndeclared = ({ _def }: Schema) =>
  _def?.unknownKeys === 'passthrough' ||
  (_def?.catchall?._def?.typeName ?? 'ZodNever') !== 'ZodNever';

const refuse = (message: string): never => {
  throw new StandardError(StandardErrorCode.INVALID_ADJUSTMENT, message);
};

// DynamoDB compares decimals, so a threshold like 0.3 - 0.1 loses the noise
// binary floating point adds.
const decimal = (value: number) =>
  Number.isInteger(value) ? value : Number(value.toPrecision(15));

/**
 * Checks an adjustment against the entity's schema. Throws
 * `INVALID_ADJUSTMENT` for a field the schema doesn't declare, one that can't
 * hold a number, or a fraction of a whole number.
 *
 * Returns the condition that keeps each result within its field's `min` and
 * `max`, or undefined when none applies. Only the limit an adjustment moves
 * towards is checked, so a value already outside can be brought back.
 */
export const adjustmentLimits = (
  entityType: EntityType,
  config: { baseSchema?: unknown; createSchema?: unknown } | undefined,
  adjustments: Record<string, number>,
): ConditionExpression | undefined => {
  const schemas = [config?.baseSchema, config?.createSchema].filter(
    (schema): schema is Schema => !!(schema as Schema | undefined)?.shape,
  );
  if (!schemas.length) return undefined;

  const conditions: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, number> = {};

  for (const [index, [field, delta]] of Object.entries(adjustments).entries()) {
    const declaring = schemas.find(
      ({ shape }) =>
        shape && Object.prototype.hasOwnProperty.call(shape, field),
    );
    if (!declaring?.shape) {
      if (schemas.some(acceptsUndeclared)) continue;
      return refuse(`'${field}' is not a field of '${entityType}'`);
    }

    const { typeName, checks = [] } = unwrap(declaring.shape[field])._def ?? {};
    if (typeName && NOT_NUMBERS.has(typeName)) {
      refuse(`'${field}' of '${entityType}' is not a number`);
    }
    if (typeName !== 'ZodNumber') continue;

    for (const [at, { kind, value = 0, inclusive }] of checks.entries()) {
      if (kind === 'int' && !Number.isInteger(delta)) {
        refuse(`'${field}' of '${entityType}' takes whole numbers`);
      }
      const isMin = kind === 'min' && delta < 0;
      const isMax = kind === 'max' && delta > 0;
      if (!isMin && !isMax) continue;

      const operator = `${isMin ? '>' : '<'}${inclusive ? '=' : ''}`;
      const name = `#limit_${index}`;
      const threshold = `:limit_${index}_${at}`;
      names['#limit_data'] = 'data';
      names[name] = field;
      values[threshold] = decimal(value - delta);
      const within = `#limit_data.${name} ${operator} ${threshold}`;

      // A missing field counts as 0, as the adjustment itself reads it.
      const zeroIsWithin =
        (isMin ? delta > value : delta < value) ||
        (!!inclusive && delta === value);
      conditions.push(
        zeroIsWithin
          ? `(attribute_not_exists(#limit_data.${name}) OR ${within})`
          : within,
      );
    }
  }

  if (!conditions.length) return undefined;
  return {
    // A condition on a missing field alone would hold for a missing entity.
    ConditionExpression: ['attribute_exists(PK)', ...conditions].join(' AND '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: marshall(values) as Record<
      string,
      AttributeValue
    >,
  };
};

/** Both conditions, when there are two. */
export const bothConditions = (
  first: ConditionExpression | undefined,
  second: ConditionExpression | undefined,
): ConditionExpression | undefined => {
  if (!first || !second) return first ?? second;
  return {
    ConditionExpression: `(${first.ConditionExpression}) AND (${second.ConditionExpression})`,
    ExpressionAttributeNames: {
      ...first.ExpressionAttributeNames,
      ...second.ExpressionAttributeNames,
    },
    ExpressionAttributeValues: {
      ...first.ExpressionAttributeValues,
      ...second.ExpressionAttributeValues,
    },
  };
};
