import {
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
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

// An update that meets another write to the same item at the same moment is
// cancelled by DynamoDB with TransactionConflict, writing nothing. Core runs
// it again, reads included, before reporting TRANSACTION_CONFLICT. LocalStack
// doesn't produce these conflicts, so the first write is made to fail.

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

const repo = container.entityRepository;
const USER = MockEntityType.USER as unknown as EntityType;

const conflict = () =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
  });
// What a plain UpdateItem meets when the item is in a transaction in progress.
const inProgress = () =>
  new TransactionConflictException({
    message: 'Transaction is ongoing for the item',
    $metadata: {},
  });

const newUser = async (username: string) =>
  (
    await repo.createEntity(USER, {
      name: 'Ann',
      username,
    } as never)
  ).entityId as string;

describe('an update that conflicted with another write', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterEach(() => vi.restoreAllMocks());

  it('runs again, reading the entity again, and claims the unique value', async () => {
    const id = await newUser('ann-1');
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValueOnce(conflict() as never);
    const getItem = vi.spyOn(dynamodbClient, 'getItem');

    const updated = await repo.updateEntity(USER, id, {
      data: { username: 'ann-2', city: 'Ipoh' },
    } as never);

    expect(updated.data).toMatchObject({ username: 'ann-2', city: 'Ipoh' });
    expect(transact).toHaveBeenCalledTimes(2);
    // Each attempt read what the entity was.
    expect(
      getItem.mock.calls.filter(
        ([input]) =>
          (input as { Key: { SK: { S: string } } }).Key.SK.S === '#METADATA#',
      ).length,
    ).toBeGreaterThanOrEqual(2);
    const owner = await repo.getEntityByUniqueField(USER, 'username', 'ann-2');
    expect(owner.entityId).toBe(id);
  });

  it('reports TRANSACTION_CONFLICT once its retries run out, having written nothing', async () => {
    const id = await newUser('bea-1');
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValue(conflict() as never);

    await expect(
      repo.updateEntity(USER, id, { data: { username: 'bea-2' } } as never),
    ).rejects.toMatchObject({ code: StandardErrorCode.TRANSACTION_CONFLICT });
    expect(transact).toHaveBeenCalledTimes(3);
    vi.restoreAllMocks();
    const stored = await repo.getEntity(USER, id, { consistentRead: true });
    expect(stored.data.username).toBe('bea-1');
  });

  it('runs again a plain update that met a transaction in progress', async () => {
    const id = await newUser('cy-1');
    const update = vi
      .spyOn(dynamodbClient, 'updateItem')
      .mockRejectedValueOnce(inProgress() as never);

    const updated = await repo.updateEntity(USER, id, {
      data: { city: 'Klang' },
    } as never);

    expect(updated.data.city).toBe('Klang');
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('reports TRANSACTION_CONFLICT for a plain update still meeting a transaction after its retries', async () => {
    const id = await newUser('ed-1');
    const update = vi
      .spyOn(dynamodbClient, 'updateItem')
      .mockRejectedValue(inProgress() as never);

    await expect(
      repo.updateEntity(USER, id, { data: { city: 'Kuantan' } } as never),
    ).rejects.toMatchObject({ code: StandardErrorCode.TRANSACTION_CONFLICT });
    expect(update).toHaveBeenCalledTimes(3);
  });

  it("doesn't run again an update whose condition failed", async () => {
    const id = await newUser('di-1');
    const transact = vi.spyOn(dynamodbClient, 'transactWriteItems');

    await expect(
      repo.updateEntity(USER, id, { data: { username: 'di-2' } } as never, {
        ConditionExpression: 'attribute_not_exists(PK)',
      }),
    ).rejects.toMatchObject({
      code: StandardErrorCode.CONDITIONAL_CHECK_FAILED,
    });
    expect(transact).toHaveBeenCalledTimes(1);
  });
});
