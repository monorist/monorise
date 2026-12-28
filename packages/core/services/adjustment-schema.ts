import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import { StandardError, StandardErrorCode } from '../errors/standard-error';

type ConditionExpression = {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
};

type Check = { kind: string; value?: number; inclusive?: boolean };

// The parts of a zod schema read here. Read by name rather than instanceof,
// since a project can bundle its own copy of zod.
type SchemaDef = {
  typeName?: string;
  innerType?: Schema;
  schema?: Schema;
  type?: Schema;
  unknownKeys?: string;
  catchall?: Schema;
  checks?: Check[];
  options?: Schema[];
  out?: Schema;
  value?: unknown;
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
  'ZodPipeline',
]);

// Types that never hold a number.
const NOT_NUMBERS = new Set([
  'ZodString',
  'ZodBoolean',
  'ZodBigInt',
  'ZodDate',
  'ZodEnum',
  'ZodObject',
  'ZodDiscriminatedUnion',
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
      current._def?.innerType ??
      current._def?.schema ??
      current._def?.type ??
      current._def?.out;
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

/**
 * The checks on each kind of number a field may hold: one list for a number,
 * one per number option of a union, none for a field that can't hold one. A
 * type this doesn't know may hold any number.
 */
const numberKinds = (schema: Schema): Check[][] => {
  const {
    typeName = '',
    checks = [],
    options,
    value,
  } = unwrap(schema)._def ?? {};
  if (NOT_NUMBERS.has(typeName)) return [];
  if (typeName === 'ZodNumber') return [checks];
  if (typeName === 'ZodUnion' && options) return options.flatMap(numberKinds);
  if (typeName === 'ZodLiteral') {
    if (typeof value !== 'number') return [];
    return [[{ kind: 'equal', value }]];
  }
  return [[]];
};

// What a DynamoDB number holds.
const MAX_DIGITS = 38;
const MAX_EXPONENT = 125;

// A number as digits × 10^exponent, exactly as it's sent to DynamoDB.
const toDecimal = (value: number): { digits: bigint; exponent: number } => {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return {
    digits: BigInt(whole + fraction),
    exponent: Number(exponent) - fraction.length,
  };
};

const powerOfTen = (exponent: number) => BigInt(`1${'0'.repeat(exponent)}`);

/** `a + b` as DynamoDB adds them: in decimals, so 0.1 + 0.2 is 0.3. */
export const addDecimals = (a: number, b: number): number => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a + b;
  const x = toDecimal(a);
  const y = toDecimal(b);
  const exponent = Math.min(x.exponent, y.exponent);
  const digits =
    x.digits * powerOfTen(x.exponent - exponent) +
    y.digits * powerOfTen(y.exponent - exponent);
  return Number(`${digits}e${exponent}`);
};

/**
 * `limit - delta` as a DynamoDB number, worked out in decimals: DynamoDB adds
 * them exactly, so a difference in binary floating point would let a result
 * just past a limit through. Undefined when no stored number reaches it.
 */
const thresholdOf = (
  limit: number,
  delta: number,
  isMin: boolean,
): string | undefined => {
  if (!Number.isFinite(limit)) return undefined;
  const a = toDecimal(limit);
  const b = toDecimal(delta);
  let exponent = Math.min(a.exponent, b.exponent);
  let digits =
    a.digits * powerOfTen(a.exponent - exponent) -
    b.digits * powerOfTen(b.exponent - exponent);

  const size = String(digits).replace('-', '').length;
  if (size + exponent > MAX_EXPONENT) return undefined;
  if (size > MAX_DIGITS) {
    // Rounded to the stricter side.
    const dropped = powerOfTen(size - MAX_DIGITS);
    const rest = digits % dropped;
    digits /= dropped;
    exponent += size - MAX_DIGITS;
    if (isMin && rest > 0) digits += BigInt(1);
    if (!isMin && rest < 0) digits -= BigInt(1);
  }
  return `${digits}e${exponent}`;
};

type Limit = {
  operator: '<' | '<=' | '>' | '>=' | '=';
  /** What to compare the value stored before the adjustment with. */
  threshold: string;
  /** Whether the adjustment alone, of a missing field, is within it. */
  takesDelta: boolean;
};

/**
 * The limit a check puts on the stored value, so that adding `delta` meets it.
 * None for a `min` or `max` the adjustment moves away from, unless `always`.
 */
const limitOf = (
  { kind, value = 0, inclusive }: Check,
  delta: number,
  always: boolean,
): Limit[] => {
  const isMin = kind === 'min' && (always || delta < 0);
  const isMax = kind === 'max' && (always || delta > 0);
  const isEqual = kind === 'equal';
  if (!isMin && !isMax && !isEqual) return [];
  const threshold = thresholdOf(value, delta, isMin);
  if (threshold === undefined) return [];
  if (isEqual) {
    return [{ operator: '=', threshold, takesDelta: delta === value }];
  }
  return [
    {
      operator: `${isMin ? '>' : '<'}${inclusive ? '=' : ''}`,
      threshold,
      takesDelta:
        (isMin ? delta > value : delta < value) ||
        (!!inclusive && delta === value),
    },
  ];
};

// DynamoDB takes 100 values in an IN, and 4 KB in an expression, which the
// entity's own conditions share.
const MAX_IN_VALUES = 100;
const MAX_LIMITS_LENGTH = 3000;

/**
 * Checks an adjustment against the entity's schema. Throws
 * `INVALID_ADJUSTMENT` for a field the schema doesn't declare, one that can't
 * hold a number, or a fraction of a whole number.
 *
 * Returns the condition that keeps each result within its field's `min` and
 * `max`, or undefined when none applies. Only the limit an adjustment moves
 * towards is checked, so a value already outside can be brought back. A union
 * of several has no such direction: the result must be within one of them.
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
  const names: Record<string, string> = { '#data': 'data' };
  const values: Record<string, AttributeValue> = {};
  const valueOf = (number: string) => {
    const placeholder = `:limit${Object.keys(values).length}`;
    values[placeholder] = { N: number };
    return placeholder;
  };

  for (const [index, [field, delta]] of Object.entries(adjustments).entries()) {
    const declaring = schemas.find(
      ({ shape }) =>
        shape && Object.prototype.hasOwnProperty.call(shape, field),
    );
    if (!declaring?.shape) {
      if (schemas.some(acceptsUndeclared)) continue;
      return refuse(`'${field}' is not a field of '${entityType}'`);
    }

    const kinds = numberKinds(declaring.shape[field]);
    if (!kinds.length) {
      return refuse(`'${field}' of '${entityType}' is not a number`);
    }
    const fitting = kinds.filter(
      (checks) =>
        Number.isInteger(delta) || !checks.some(({ kind }) => kind === 'int'),
    );
    if (!fitting.length) {
      return refuse(`'${field}' of '${entityType}' takes whole numbers`);
    }

    const limits = fitting.map((checks) =>
      checks.flatMap((check) => limitOf(check, delta, kinds.length > 1)),
    );
    // A kind without a limit takes any result.
    if (limits.some((limit) => !limit.length)) continue;

    const ref = `#data.#limit${index}`;
    names[`#limit${index}`] = field;
    // The result fits the field when it fits any one kind of number.
    const fits: string[] = [];
    // A missing field counts as 0, as the adjustment itself reads it.
    if (limits.some((limit) => limit.every(({ takesDelta }) => takesDelta))) {
      fits.push(`attribute_not_exists(${ref})`);
    }
    const exact: string[] = [];
    for (const limit of limits) {
      if (limit[0].operator === '=') {
        exact.push(valueOf(limit[0].threshold));
        continue;
      }
      fits.push(
        limit
          .map(
            ({ operator, threshold }) =>
              `${ref} ${operator} ${valueOf(threshold)}`,
          )
          .join(' AND '),
      );
    }
    while (exact.length) {
      fits.push(`${ref} IN (${exact.splice(0, MAX_IN_VALUES).join(', ')})`);
    }
    // DynamoDB refuses parentheses that aren't needed.
    conditions.push(fits.length > 1 ? `(${fits.join(' OR ')})` : fits[0]);
  }

  if (!conditions.length) return undefined;
  // A condition on a missing field alone would hold for a missing entity.
  const expression = ['attribute_exists(PK)', ...conditions].join(' AND ');
  if (expression.length > MAX_LIMITS_LENGTH) {
    return refuse(
      `The fields of '${entityType}' take too many kinds of number to check in one adjustment`,
    );
  }
  return {
    ConditionExpression: expression,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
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
