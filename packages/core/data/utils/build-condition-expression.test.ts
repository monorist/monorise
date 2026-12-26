import { describe, expect, it } from 'vitest';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { buildConditionExpression } from './build-condition-expression';

describe('buildConditionExpression', () => {
  it('builds base condition when where is empty', () => {
    const result = buildConditionExpression({});

    expect(result.ConditionExpression).toBe('attribute_exists(PK)');
    expect(result.ExpressionAttributeNames).toEqual({ '#data': 'data' });
    expect(result.ExpressionAttributeValues).toEqual({});
  });

  it('treats bare value as $eq shorthand', () => {
    const result = buildConditionExpression({ status: 'pending' });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 = :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'status',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: 'pending' },
    });
  });

  it('builds explicit $eq condition', () => {
    const result = buildConditionExpression({ status: { $eq: 'pending' } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 = :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'status',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: 'pending' },
    });
  });

  it('builds $ne condition', () => {
    const result = buildConditionExpression({ status: { $ne: 'done' } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 <> :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'status',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: 'done' },
    });
  });

  it('builds $gt condition', () => {
    const result = buildConditionExpression({ balance: { $gt: 10 } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 > :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'balance',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { N: '10' },
    });
  });

  it('builds $lt condition', () => {
    const result = buildConditionExpression({ balance: { $lt: 10 } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 < :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'balance',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { N: '10' },
    });
  });

  it('builds $gte condition', () => {
    const result = buildConditionExpression({ balance: { $gte: 10 } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 >= :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'balance',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { N: '10' },
    });
  });

  it('builds $lte condition', () => {
    const result = buildConditionExpression({ balance: { $lte: 10 } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 <= :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'balance',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { N: '10' },
    });
  });

  it('builds $exists condition without attribute values', () => {
    const result = buildConditionExpression({ archivedAt: { $exists: false } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND attribute_not_exists(#data.#where0)',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'archivedAt',
    });
    expect(result.ExpressionAttributeValues).toEqual({});
  });

  it('builds $exists true condition without attribute values', () => {
    const result = buildConditionExpression({ archivedAt: { $exists: true } });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND attribute_exists(#data.#where0)',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'archivedAt',
    });
    expect(result.ExpressionAttributeValues).toEqual({});
  });

  it('builds $beginsWith condition', () => {
    const result = buildConditionExpression({
      status: { $beginsWith: 'pend' },
    });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND begins_with(#data.#where0, :where0)',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'status',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: 'pend' },
    });
  });

  it('builds multi-clause condition with AND', () => {
    const result = buildConditionExpression({
      status: 'pending',
      balance: { $gte: 100 },
      code: { $beginsWith: 'TX-' },
    });

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 = :where0 AND #data.#where1 >= :where1 AND begins_with(#data.#where2, :where2)',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'status',
      '#where1': 'balance',
      '#where2': 'code',
    });
    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: 'pending' },
      ':where1': { N: '100' },
      ':where2': { S: 'TX-' },
    });
  });

  // A clause that comes out undefined checks nothing, and leaves no attribute
  // name behind: DynamoDB refuses a name that no expression uses.
  it('skips a field whose clause is undefined without leaving its name', () => {
    // A `where` function can return undefined for a field at runtime.
    const result = buildConditionExpression({
      status: undefined,
      age: 3,
    } as never);

    expect(result.ConditionExpression).toBe(
      'attribute_exists(PK) AND #data.#where0 = :where0',
    );
    expect(result.ExpressionAttributeNames).toEqual({
      '#data': 'data',
      '#where0': 'age',
    });
  });

  it('refuses an operator compared with undefined', () => {
    for (const op of [
      '$eq',
      '$ne',
      '$gt',
      '$lt',
      '$gte',
      '$lte',
      '$beginsWith',
    ]) {
      let thrown: unknown;
      try {
        buildConditionExpression({ status: { [op]: undefined } } as never);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(StandardError);
      expect((thrown as StandardError).code).toBe(
        StandardErrorCode.INVALID_CONDITION,
      );
    }
  });

  // ISO times compare correctly as strings.
  it('compares with a string, such as an ISO time', () => {
    const result = buildConditionExpression({
      lastMessageAt: { $lt: '2026-12-24T00:00:00.000Z' },
    });

    expect(result.ExpressionAttributeValues).toEqual({
      ':where0': { S: '2026-12-24T00:00:00.000Z' },
    });
  });

  // Found in review: a clause with no known operator was left out, so the
  // write went ahead unchecked.
  it('refuses a clause with no known operator', () => {
    for (const clause of [{ $in: ['draft'] }, { $gtt: 0 }, ['a']]) {
      let thrown: unknown;
      try {
        buildConditionExpression({ status: clause } as never);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(StandardError);
      expect((thrown as StandardError).code).toBe(
        StandardErrorCode.INVALID_CONDITION,
      );
    }
  });
});
