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
import { StandardErrorCode } from '../../errors/standard-error';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';
import { EVENT } from '../../types/event';

// A transaction whose create claims a unique value another entity holds is
// answered as a lone create is, UNIQUE_VALUE_EXISTS naming the field, not as
// a failed transaction. Two transactions racing for the same value can be
// cancelled with TransactionConflict instead; the loser runs again and is
// then told the value exists.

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

const USER = MockEntityType.USER as unknown as EntityType;

const createUser = (username: string) => ({
  operation: 'createEntity',
  entityType: MockEntityType.USER,
  payload: { name: 'Ann', username },
});

const post = async (operations: object[]) => {
  const res = await app.request('/transaction', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operations }),
  });
  return {
    status: res.status,
    data: (await res.json()) as Record<string, unknown>,
  };
};

const conflict = () =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: [
      { Code: 'None' },
      { Code: 'None' },
      { Code: 'TransactionConflict' },
    ],
  });

describe('a unique value taken inside a transaction', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
    publishEvent.mockClear();
  });

  it('answers 409 UNIQUE_VALUE_EXISTS naming the field', async () => {
    await container.entityRepository.createEntity(USER, {
      name: 'Existing',
      username: 'taken-1',
    } as never);

    const { status, data } = await post([
      {
        operation: 'createEntity',
        entityType: MockEntityType.PRODUCT,
        payload: { name: 'p', description: 'd', price: 1 },
      },
      createUser('taken-1'),
    ]);

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'taken-1' already exists",
      operationIndex: 1,
      details: { field: 'username', operationIndex: 1 },
    });
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('throws UNIQUE_VALUE_EXISTS in-process, with the field and operation', async () => {
    await container.entityRepository.createEntity(USER, {
      name: 'Existing',
      username: 'taken-2',
    } as never);

    const error = await container.transactionService
      .executeTransaction([
        {
          operation: 'createEntity',
          entityType: MockEntityType.PRODUCT,
          payload: { name: 'p', description: 'd', price: 1 },
        },
        createUser('taken-2'),
      ] as never)
      .catch((err: unknown) => err);

    expect(error).toMatchObject({
      code: StandardErrorCode.UNIQUE_VALUE_EXISTS,
    });
    expect(JSON.parse((error as { context: string }).context)).toEqual({
      field: 'username',
      operationIndex: 1,
    });
    expect((error as { details: unknown }).details).toEqual({
      field: 'username',
      operationIndex: 1,
    });
  });

  it('names a value that contains # in full', async () => {
    await container.entityRepository.createEntity(USER, {
      name: 'Existing',
      username: 'a#b#c',
    } as never);

    const error = await container.transactionService
      .executeTransaction([createUser('a#b#c')] as never)
      .catch((err: unknown) => err);

    expect(error).toMatchObject({
      code: StandardErrorCode.UNIQUE_VALUE_EXISTS,
      message: "username 'a#b#c' already exists",
    });
    expect(JSON.parse((error as { context: string }).context)).toEqual({
      field: 'username',
      operationIndex: 0,
    });
  });

  it('settles two identical transactions racing for one value: one commits, one is told it exists', async () => {
    const results = await Promise.all([
      post([createUser('race-1')]),
      post([createUser('race-1')]),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.data.code).toBe(
      'UNIQUE_VALUE_EXISTS',
    );
  });

  // LocalStack serializes transactions, so the conflict real DynamoDB gives
  // the loser of a race is made here.
  it('runs again a transaction cancelled by a conflict, then reports the taken value', async () => {
    await container.entityRepository.createEntity(USER, {
      name: 'Winner',
      username: 'race-2',
    } as never);
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValueOnce(conflict() as never);

    const { status, data } = await post([createUser('race-2')]);

    expect(transact).toHaveBeenCalledTimes(2);
    expect(status).toBe(409);
    expect(data.code).toBe('UNIQUE_VALUE_EXISTS');
  });

  it('commits a transaction whose first attempt met a conflict', async () => {
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValueOnce(conflict() as never);

    const { status, data } = await post([createUser('fresh-1')]);

    expect(transact).toHaveBeenCalledTimes(2);
    expect(status).toBe(200);
    const owner = await container.entityRepository.getEntityByUniqueField(
      USER,
      'username',
      'fresh-1',
    );
    const [result] = data.results as { entityId: string }[];
    expect(owner.entityId).toBe(result.entityId);
    // The cancelled attempt sent nothing: one create, one event.
    const created = publishEvent.mock.calls.filter(
      ([sent]) => sent.event === EVENT.CORE.ENTITY_CREATED,
    );
    expect(created).toHaveLength(1);
    expect(created[0][0].payload.entityId).toBe(result.entityId);
  });

  it("doesn't run again a cancellation whose condition failed alongside a conflict", async () => {
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValue(
        new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [
            { Code: 'ConditionalCheckFailed' },
            { Code: 'None' },
            { Code: 'TransactionConflict' },
          ],
        }) as never,
      );

    const { status, data } = await post([createUser('mixed-1')]);

    expect(transact).toHaveBeenCalledTimes(1);
    expect(status).toBe(409);
    expect(data.code).toBe('TRANSACTION_FAILED');
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('answers 409 TRANSACTION_CONFLICT when the conflict outlasts the retries', async () => {
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValue(conflict() as never);

    const { status, data } = await post([createUser('busy-1')]);

    expect(transact).toHaveBeenCalledTimes(3);
    expect(status).toBe(409);
    expect(data.code).toBe('TRANSACTION_CONFLICT');
    expect(publishEvent).not.toHaveBeenCalled();
  });
});
