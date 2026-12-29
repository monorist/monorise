import { adjustStart } from '../helpers/stored-defaults';
import { isDeepStrictEqual } from 'node:util';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import {
  type AnyEntity,
  type RuleIssue,
  checkRules,
  fillDefaults,
  planChange,
} from '@monorise/base';
import * as z from 'zod';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { forLog } from '../helpers/debug';
import { addDecimals } from './adjustment-schema';

type Data = Record<string, unknown>;

export type ConditionExpression = {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
};

const refuse = (issues: RuleIssue[]): never => {
  throw new z.ZodError(issues as unknown as z.core.$ZodIssue[]);
};

const logThrown = (entity: AnyEntity) => (rule: string, error: unknown) =>
  console.warn(
    `[monorise] A write was refused: rule '${rule}' of '${entity.name}' threw.`,
    forLog(error),
  );

/** A value as DynamoDB stores it: no undefined keys, numbers as text. */
const asStored = (value: unknown): AttributeValue | undefined =>
  value === undefined
    ? undefined
    : marshall({ value }, { removeUndefinedValues: true }).value;

const isSame = (a: unknown, b: unknown) =>
  isDeepStrictEqual(asStored(a), asStored(b));

/**
 * The numbers next to one, between which every stored number that reads back
 * as it lies. DynamoDB adds in decimals, so an adjusted field can hold more
 * digits than the number it's read as, a whole one included, and would never
 * equal it. No other whole number lies between them.
 */
const neighbours = (
  value: unknown,
): [AttributeValue, AttributeValue] | undefined => {
  // Nothing but 0 reads back as 0.
  if (typeof value !== 'number' || value === 0) return undefined;
  const beside = (step: 1 | -1) => {
    const bits = new BigInt64Array(new Float64Array([value]).buffer);
    bits[0] += BigInt(step);
    return new Float64Array(bits.buffer)[0];
  };
  const [low, high] = [beside(-1), beside(1)].sort((a, b) => a - b);
  return [{ N: String(low) }, { N: String(high) }];
};

/** Throws a ZodError when a new entity's data breaks a rule. */
export const assertCreateRules = (entity: AnyEntity, data: Data): void => {
  const issues = checkRules(
    entity,
    'create',
    { next: data },
    { onThrow: logThrown(entity) },
  );
  if (issues.length) refuse(issues);
};

export type GuardedChange = {
  /**
   * The stored fields the check reads. With none, the change is checked
   * without a read, and written without a guard.
   */
  needs: string[];
  /** What the change breaks, given the entity's stored data. */
  issues: (stored?: Data) => RuleIssue[];
  /** The condition that `needs` still hold the values the check read. */
  guard: (stored: Data) => ConditionExpression | undefined;
  /** Whether that condition holds for `current`. */
  holds: (stored: Data, current: Data) => boolean;
};

/**
 * Plans a change to an entity: which of its rules it touches, and which stored
 * fields checking them takes.
 *
 * `values` are the fields an update sets, or the amounts an adjustment adds.
 * An `immutable` field may only be sent with its stored value, unless
 * `allowImmutable`.
 */
export const planGuardedChange = (
  entity: AnyEntity,
  operation: 'update' | 'adjust',
  values: Data,
  { allowImmutable = false }: { allowImmutable?: boolean } = {},
): GuardedChange => {
  // An undefined value isn't written, so it isn't a change.
  const changed = Object.keys(values).filter(
    (field) => values[field] !== undefined,
  );
  const fixed = allowImmutable
    ? []
    : changed.filter((field) => entity.immutable.includes(field));
  const plan = planChange(entity, operation, changed);
  const needs = [...new Set([...plan.needs, ...fixed])];

  const after = (stored: Data, filled: Data): Data => ({
    ...filled,
    ...Object.fromEntries(
      changed.map((field) => [
        field,
        operation === 'adjust'
          ? addDecimals(
              Number(stored[field] ?? adjustStart(entity, field)),
              values[field] as number,
            )
          : values[field],
      ]),
    ),
  });

  return {
    needs,
    issues: (stored = {}) => {
      const prev = fillDefaults(entity, stored);
      return [
        ...fixed
          .filter(
            (field) =>
              operation === 'adjust' || !isSame(prev[field], values[field]),
          )
          .map((field) => ({
            code: 'custom' as const,
            message: `'${field}' can't be changed`,
            path: [field],
            params: { rule: 'immutable' },
          })),
        ...checkRules(
          entity,
          operation,
          { prev, next: after(stored, prev) },
          { rules: plan.rules, onThrow: logThrown(entity) },
        ),
      ];
    },
    // Compared with the raw stored values, not with defaults filled in: the
    // condition is on what the item holds.
    guard: (stored) => {
      if (!needs.length) return undefined;
      const conditions = ['attribute_exists(PK)'];
      const names: Record<string, string> = { '#data': 'data' };
      const guarded: Record<string, AttributeValue> = {};
      for (const [index, field] of needs.entries()) {
        names[`#guard${index}`] = field;
        const value = asStored(stored[field]);
        if (value === undefined) {
          conditions.push(`attribute_not_exists(#data.#guard${index})`);
          continue;
        }
        const range = neighbours(stored[field]);
        if (range) {
          [guarded[`:guard${index}`], guarded[`:guard${index}to`]] = range;
          conditions.push(
            `#data.#guard${index} > :guard${index} AND #data.#guard${index} < :guard${index}to`,
          );
          continue;
        }
        guarded[`:guard${index}`] = value;
        conditions.push(`#data.#guard${index} = :guard${index}`);
      }
      return {
        ConditionExpression: conditions.join(' AND '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: guarded,
      };
    },
    holds: (stored, current) =>
      needs.every((field) => isSame(stored[field], current[field])),
  };
};

/** Throws a ZodError when the change breaks a rule of the stored entity. */
export const assertChange = (change: GuardedChange, stored?: Data): void => {
  const issues = change.issues(stored);
  if (issues.length) refuse(issues);
};

type FailedItem = { Item?: Record<string, AttributeValue> };

/**
 * The item a write's failed condition returned, or undefined when the error
 * isn't a failed condition. `Item` is missing when there was no such item.
 */
const failedItemOf = (err: unknown): FailedItem | undefined => {
  const cause =
    err instanceof StandardError &&
    err.code === StandardErrorCode.CONDITIONAL_CHECK_FAILED
      ? err.lastError
      : err;
  const { name, Item, CancellationReasons } = (cause ?? {}) as FailedItem & {
    name?: string;
    CancellationReasons?: (FailedItem & { Code?: string })[];
  };
  if (name === 'ConditionalCheckFailedException') return { Item };
  // An update that moves a unique value: the entity's own item comes first.
  const [first] = CancellationReasons ?? [];
  return first?.Code === 'ConditionalCheckFailed'
    ? { Item: first.Item }
    : undefined;
};

export const dataOfItem = (item: Record<string, AttributeValue>): Data =>
  item.data ? (unmarshall({ data: item.data }).data as Data) : {};

export const GUARD_ATTEMPTS = 3;

export const guardConflict = (lastError?: unknown) =>
  new StandardError(
    StandardErrorCode.TRANSACTION_CONFLICT,
    'Another request wrote the same data at the same time; retry',
    lastError,
  );

/**
 * Checks a change and writes it under its guard, so what's stored never breaks
 * a rule, whatever is written at the same time. A write whose guard failed is
 * checked again on the item the failure returned, up to GUARD_ATTEMPTS writes.
 *
 * `write` gets the guard to add to its own condition, and the stored data it
 * was checked on, if it was read.
 */
export const writeGuarded = async <R>(
  change: GuardedChange,
  read: (opts: { consistentRead: boolean }) => Promise<Data>,
  write: (guard?: ConditionExpression, stored?: Data) => Promise<R>,
): Promise<R> => {
  if (!change.needs.length) {
    assertChange(change);
    return write();
  }

  let stored: Data;
  try {
    stored = await read({ consistentRead: false });
    // A lagging copy can break a rule the latest one keeps.
    if (change.issues(stored).length) {
      stored = await read({ consistentRead: true });
    }
  } catch (err) {
    if (
      !(err instanceof StandardError) ||
      err.code !== StandardErrorCode.ENTITY_IS_UNDEFINED
    ) {
      throw err;
    }
    // One just created may not have reached the copy that was read.
    stored = await read({ consistentRead: true });
  }

  for (let attempt = 1; ; attempt++) {
    assertChange(change, stored);
    try {
      return await write(change.guard(stored), stored);
    } catch (err) {
      const failed = failedItemOf(err);
      if (!failed) throw err;
      if (!failed.Item) {
        throw new StandardError(
          StandardErrorCode.ENTITY_NOT_FOUND,
          'Entity not found',
          err,
        );
      }
      const current = dataOfItem(failed.Item);
      // The guard held, so it's the caller's own condition that failed.
      if (change.holds(stored, current)) throw err;
      if (attempt === GUARD_ATTEMPTS) throw guardConflict(err);
      stored = current;
    }
  }
};
