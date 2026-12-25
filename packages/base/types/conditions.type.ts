import type { z } from 'zod';

export type WhereOperator =
  | { $eq: string | number | boolean }
  | { $ne: string | number | boolean }
  // Numbers, or strings such as ISO times, which DynamoDB compares in order.
  | { $gt: number | string }
  | { $lt: number | string }
  | { $gte: number | string }
  | { $lte: number | string }
  | { $exists: boolean }
  | { $beginsWith: string };

export type WhereClause = WhereOperator | string | number | boolean;

export type WhereConditions = Record<string, WhereClause>;

/**
 * The condition a client names on an update or adjustment: the bare name, or
 * the name with values for a condition that declares `args`.
 *
 * @example `'publish'`, `{ name: 'unchangedSince', args: { version: 3 } }`
 */
export type NamedCondition = string | { name: string; args?: unknown };

/** The schema a condition's `args` are checked against: named values. */
export type ConditionArgsSchema = z.AnyZodObject;

type SavedData<B extends z.ZodRawShape> = Partial<z.infer<z.ZodObject<B>>>;

export type AdjustmentConditionFn<B extends z.ZodRawShape = z.ZodRawShape> = (
  data: SavedData<B>,
  adjustments: Record<string, number>,
) => WhereConditions;

/**
 * An adjustment condition that takes values from the client. Core checks the
 * client's `args` against `args` and passes what it parsed to `where`.
 */
export type AdjustmentConditionWithArgs<
  B extends z.ZodRawShape = z.ZodRawShape,
  A extends ConditionArgsSchema = ConditionArgsSchema,
> = {
  args: A;
  where: (
    data: SavedData<B>,
    adjustments: Record<string, number>,
    args: z.output<A>,
  ) => WhereConditions;
};

export type AdjustmentCondition<
  B extends z.ZodRawShape = z.ZodRawShape,
  A extends ConditionArgsSchema = ConditionArgsSchema,
> =
  | WhereConditions
  | AdjustmentConditionFn<B>
  | AdjustmentConditionWithArgs<B, A>;

export type UpdateConditionFn<B extends z.ZodRawShape = z.ZodRawShape> = (
  data: SavedData<B>,
) => WhereConditions;

/**
 * An update condition that takes values from the client. Core checks the
 * client's `args` against `args` and passes what it parsed to `where`.
 */
export type UpdateConditionWithArgs<
  B extends z.ZodRawShape = z.ZodRawShape,
  A extends ConditionArgsSchema = ConditionArgsSchema,
> = {
  args: A;
  where: (data: SavedData<B>, args: z.output<A>) => WhereConditions;
};

export type UpdateCondition<
  B extends z.ZodRawShape = z.ZodRawShape,
  A extends ConditionArgsSchema = ConditionArgsSchema,
> = WhereConditions | UpdateConditionFn<B> | UpdateConditionWithArgs<B, A>;

/**
 * Named conditions, each with its own `args` schema inferred from the config
 * (`A` maps a condition's name to its schema).
 */
export type AdjustmentConditions<B extends z.ZodRawShape, A> = {
  [K in keyof A]: AdjustmentCondition<
    B,
    A[K] extends ConditionArgsSchema ? A[K] : ConditionArgsSchema
  >;
};

export type UpdateConditions<B extends z.ZodRawShape, A> = {
  [K in keyof A]: UpdateCondition<
    B,
    A[K] extends ConditionArgsSchema ? A[K] : ConditionArgsSchema
  >;
};
