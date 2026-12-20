import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

// Deleting an entity frees its unique values in the same transaction, so
// another entity can take one straight away, without waiting for replication
// to delete the UNIQUE# rows. Replication isn't run here at all.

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
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const repo = container.entityRepository;
const USER = MockEntityType.USER as unknown as EntityType;

const createUser = async (username: string) =>
  (await repo.createEntity(USER, { name: 'Ann', username } as never))
    .entityId as string;

const uniqueRow = async (username: string) =>
  (
    await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: {
        PK: { S: `UNIQUE#username#${username}` },
        SK: { S: MockEntityType.USER },
      },
      ConsistentRead: true,
    })
  ).Item;

describe('deleting an entity frees its unique values', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('lets another entity take the value straight after DELETE /entity', async () => {
    const first = await createUser('ann');

    const res = await app.request(`/entity/${MockEntityType.USER}/${first}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect(await uniqueRow('ann')).toBeUndefined();

    const second = await createUser('ann');
    expect(
      (await repo.getEntityByUniqueField(USER, 'username', 'ann')).entityId,
    ).toBe(second);
  });

  it("lets another entity take the value straight after a transaction's deleteEntity", async () => {
    const first = await createUser('bea');

    await container.transactionService.executeTransaction([
      {
        operation: 'deleteEntity',
        entityType: USER,
        entityId: first,
      },
    ]);
    expect(await uniqueRow('bea')).toBeUndefined();

    await expect(createUser('bea')).resolves.toEqual(expect.any(String));
  });

  it('leaves a unique row another entity owns', async () => {
    const first = await createUser('cy');
    // Another entity holds the row now, as after a race with an update.
    await dynamodbClient.updateItem({
      TableName: TABLE_NAME,
      Key: {
        PK: { S: 'UNIQUE#username#cy' },
        SK: { S: MockEntityType.USER },
      },
      UpdateExpression: 'SET R1PK = :other',
      ExpressionAttributeValues: {
        ':other': { S: `${MockEntityType.USER}#other` },
      },
    });

    await repo.deleteEntity(USER, first);

    expect((await uniqueRow('cy'))?.R1PK?.S).toBe(
      `${MockEntityType.USER}#other`,
    );
    await expect(repo.getEntity(USER, first)).rejects.toMatchObject({
      code: StandardErrorCode.ENTITY_IS_UNDEFINED,
    });
  });

  it('still answers ENTITY_NOT_FOUND for an entity that is not there', async () => {
    await expect(repo.deleteEntity(USER, 'missing')).rejects.toMatchObject({
      code: StandardErrorCode.ENTITY_NOT_FOUND,
    });
  });

  it('deletes an entity of a type without unique fields as before', async () => {
    const product = await repo.createEntity(
      MockEntityType.PRODUCT as unknown as EntityType,
      { name: 'p', description: 'd', price: 1 } as never,
    );
    const transact = vi.spyOn(dynamodbClient, 'transactWriteItems');

    await repo.deleteEntity(
      MockEntityType.PRODUCT as unknown as EntityType,
      product.entityId as string,
    );

    expect(transact).not.toHaveBeenCalled();
    transact.mockRestore();
  });
});
