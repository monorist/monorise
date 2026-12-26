import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { Hono } from 'hono';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

// Every refusal of one operation names it, as an API key's or the proxy's 403
// does, so a client can tell which of its operations to fix.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: createMockEntityConfig() as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: Object.values(MockEntityType) as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
const publishEvent = vi.fn().mockResolvedValue(undefined);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const valid = {
  operation: 'createEntity',
  entityType: MockEntityType.PRODUCT,
  payload: { name: 'p', description: 'd', price: 1 },
};

const post = async (operations: unknown[]) => {
  const res = await app.request('/transaction', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operations }),
  });
  return { status: res.status, body: await res.json() };
};

beforeAll(async () => {
  await createTestTable(TABLE_NAME, dynamodbClient);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, dynamodbClient);
}, 60000);

describe('a transaction refused for one of its operations', () => {
  it.each<[string, number, unknown]>([
    [
      'INVALID_ENTITY_TYPE',
      400,
      { operation: 'deleteEntity', entityType: 'nope', entityId: 'n1' },
    ],
    ['INVALID_ENTITY_ID', 400, { ...valid, entityId: 'a/b' }],
    ['API_VALIDATION_ERROR', 400, { ...valid, payload: { name: 1 } }],
    [
      'INVALID_CONDITION',
      400,
      {
        operation: 'updateEntity',
        entityType: MockEntityType.COURSE,
        entityId: 'c1',
        payload: { title: 't' },
        condition: 'nope',
      },
    ],
    [
      'TRANSACTION_INVALID_OPERATION',
      400,
      {
        operation: 'adjustEntity',
        entityType: MockEntityType.WALLET,
        entityId: 'w1',
        adjustments: { balance: 'a' },
      },
    ],
    ['TRANSACTION_INVALID_OPERATION', 400, { ...valid, operation: 'nope' }],
    ['TRANSACTION_INVALID_OPERATION', 400, null],
    ['TRANSACTION_INVALID_OPERATION', 400, 'createEntity'],
  ])('names it with %s (%i)', async (code, status, operation) => {
    expect(await post([valid, operation])).toMatchObject({
      status,
      body: { code, operationIndex: 1 },
    });
  });

  it('does not name one when the refusal is about them all', async () => {
    const { status, body } = await post([]);
    expect(status).toBe(400);
    expect(body).not.toHaveProperty('operationIndex');
  });

  it('names it on the error thrown in-process', async () => {
    const error = await container.transactionService
      .executeTransaction([valid, { ...valid, entityId: 'a/b' }] as never)
      .catch((err: unknown) => err);
    expect(error).toMatchObject({
      code: 'INVALID_ENTITY_ID',
      operationIndex: 1,
    });
  });
});
