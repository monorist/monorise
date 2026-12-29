import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storedRange } from '../stored-number';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../test/test-utils';

const TABLE = getTableName();
const db = createDynamoDbClient();
beforeAll(() => createTestTable(TABLE, db), 60000);
afterAll(() => deleteTestTable(TABLE, db), 60000);

/** Whether DynamoDB finds a stored number within the range of another. */
const holds = async (stored: string, value: number) => {
  const Key = { PK: { S: 'n' }, SK: { S: 'n' } };
  await db.putItem({ TableName: TABLE, Item: { ...Key, n: { N: stored } } });
  const { low, high } = storedRange(value) ?? {};
  if (!low || !high) throw new Error('no range');
  const { Items } = await db.query({
    TableName: TABLE,
    KeyConditionExpression: 'PK = :pk',
    FilterExpression: `n ${low.inclusive ? '>=' : '>'} :low AND n ${high.inclusive ? '<=' : '<'} :high`,
    ExpressionAttributeValues: {
      ':pk': { S: 'n' },
      ':low': { N: low.N },
      ':high': { N: high.N },
    },
  });
  return Items?.length === 1;
};

describe('storedRange', () => {
  it.each([
    ['100', 100],
    ['100.00000000000000004', 100],
    ['99.999999999999999999', 100],
    ['0.30000000000000000001', 0.3],
    ['0.29999999999999995', 0.3],
    ['0.29999999999999999', 0.3],
    ['0.30000000000000004', 0.3],
    ['-0.29999999999999999', -0.3],
    ['-0.29999999999999995', -0.3],
    ['63.999999999999999', 64],
    ['63.99999999999999', 64],
    ['4503599627370498', 4503599627370497],
    ['4503599627370497.4', 4503599627370497],
    // Halfway: read as the even one.
    ['4503599627370497.5', 4503599627370497],
    ['4503599627370497.5', 4503599627370498],
    ['1E-130', 1e-130],
    ['1E125', 1e125],
    ['9.9999999999999999999999999999999999999E125', 1e126],
    ['-1E-130', -1e-130],
  ])('tells whether %s reads back as %d', async (stored, value) => {
    expect(await holds(stored, value)).toBe(Number(stored) === value);
  });

  it('has none for 0', () => {
    expect(storedRange(0)).toBeUndefined();
  });
});
