import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { ENTITY_REPLICATION_INDEX } from '../../configs/service.config';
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
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// Deleting an entity frees its unique values in the same transaction, so
// another entity can take one straight away, without waiting for replication
// to delete the UNIQUE# rows. Replication runs only in the last test, which
// checks its clean-up after such a delete.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const containerWith = (EmailAuthEnabledEntities: EntityType[]) => {
  const container = new DependencyContainer({
    EntityConfig: createMockEntityConfig() as unknown as Record<
      EntityType,
      ReturnType<typeof createEntityConfig>
    >,
    AllowedEntityTypes: Object.values(
      MockEntityType,
    ) as unknown as EntityType[],
    EmailAuthEnabledEntities,
    tableName: TABLE_NAME,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test injection
  (container as any)._instanceCache.set('DynamoDB', dynamodbClient);
  // biome-ignore lint/suspicious/noExplicitAny: test injection
  (container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);
  return container;
};
const container = containerWith([]);

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const repo = container.entityRepository;
const USER = MockEntityType.USER as unknown as EntityType;
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;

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

  // An entity can hold a unique value without owning its row: one it had
  // before the field was made unique, after another entity claimed it.
  const holdWithoutOwning = async (username: string) => {
    const holder = await createUser(username);
    await dynamodbClient.deleteItem({
      TableName: TABLE_NAME,
      Key: {
        PK: { S: `UNIQUE#username#${username}` },
        SK: { S: MockEntityType.USER },
      },
    });
    return { holder, owner: await createUser(username) };
  };

  it("lets a transaction's deleteEntity leave a unique row another entity owns", async () => {
    const { holder, owner } = await holdWithoutOwning('ivy');

    await container.transactionService.executeTransaction([
      { operation: 'deleteEntity', entityType: USER, entityId: holder },
    ]);

    expect((await uniqueRow('ivy'))?.R1PK?.S).toBe(
      `${MockEntityType.USER}#${owner}`,
    );
    await expect(repo.getEntity(USER, holder)).rejects.toMatchObject({
      code: StandardErrorCode.ENTITY_IS_UNDEFINED,
    });
  });

  it('lets one transaction delete two entities that hold the same unique value', async () => {
    const { holder, owner } = await holdWithoutOwning('jo');

    await container.transactionService.executeTransaction([
      { operation: 'deleteEntity', entityType: USER, entityId: holder },
      { operation: 'deleteEntity', entityType: USER, entityId: owner },
    ]);

    expect(await uniqueRow('jo')).toBeUndefined();
  });

  it('still answers ENTITY_NOT_FOUND for an entity that is not there', async () => {
    await expect(repo.deleteEntity(USER, 'missing')).rejects.toMatchObject({
      code: StandardErrorCode.ENTITY_NOT_FOUND,
    });
  });

  it('deletes an entity of a type without unique fields as before', async () => {
    const product = await repo.createEntity(PRODUCT, {
      name: 'p',
      description: 'd',
      price: 1,
    } as never);
    const transact = vi.spyOn(dynamodbClient, 'transactWriteItems');

    // No unique fields to read first, so the delete itself returns the data.
    expect(await repo.deleteEntity(PRODUCT, product.entityId as string)).toEqual(
      product.data,
    );

    expect(transact).not.toHaveBeenCalled();
    transact.mockRestore();
  });

  it('refuses one transaction that deletes an entity and gives its unique value to another', async () => {
    const first = await createUser('dee');

    // Both touch the UNIQUE# row, which DynamoDB refuses in one transaction.
    await expect(
      container.transactionService.executeTransaction([
        { operation: 'deleteEntity', entityType: USER, entityId: first },
        {
          operation: 'createEntity',
          entityType: USER,
          payload: { name: 'Dee', username: 'dee' } as never,
        },
      ]),
    ).rejects.toMatchObject({
      code: StandardErrorCode.TRANSACTION_VALIDATION_ERROR,
    });

    expect((await uniqueRow('dee'))?.R1PK?.S).toBe(
      `${MockEntityType.USER}#${first}`,
    );
  });

  it('answers TRANSACTION_CONFLICT when another write races the delete', async () => {
    const first = await createUser('fay');
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValueOnce(
        new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [
            { Code: 'None' },
            { Code: 'TransactionConflict' },
          ],
        }),
      );

    await expect(repo.deleteEntity(USER, first)).rejects.toMatchObject({
      code: StandardErrorCode.TRANSACTION_CONFLICT,
    });
    transact.mockRestore();
  });

  it('answers ENTITY_NOT_FOUND when the entity goes between the read and the delete', async () => {
    const first = await createUser('hal');
    const transact = vi
      .spyOn(dynamodbClient, 'transactWriteItems')
      .mockRejectedValueOnce(
        new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [
            { Code: 'ConditionalCheckFailed' },
            { Code: 'None' },
          ],
        }),
      );

    await expect(repo.deleteEntity(USER, first)).rejects.toMatchObject({
      code: StandardErrorCode.ENTITY_NOT_FOUND,
    });
    transact.mockRestore();
  });

  it("still has replication's clean-up remove every replica of the deleted entity", async () => {
    // Each replica delete now holds only while the replica points at the
    // removed item; every kind of replica must still pass that check.
    // Email auth on, so the entity has an EMAIL# row too.
    const first = (
      await containerWith([USER]).entityRepository.createEntity(USER, {
        name: 'Gus',
        username: 'gus',
        email: 'gus@example.com',
      } as never)
    ).entityId as string;
    const removedPk = `${MockEntityType.USER}#${first}`;
    const entity = await repo.getEntity(USER, first);
    const product = await repo.createEntity(PRODUCT, {
      name: 'p',
      description: 'd',
      price: 1,
    } as never);
    await container.tagRepository.createTag({ tagName: 'vip', entity });
    const mutual = await container.mutualRepository.createMutual(
      PRODUCT,
      product.entityId as string,
      product.data,
      USER,
      first,
      entity.data,
    );

    const replicas = async (indexName: string, rpk: string, pk: string) =>
      (
        await dynamodbClient.query({
          TableName: TABLE_NAME,
          IndexName: indexName,
          KeyConditionExpression: '#RPK = :RPK',
          ExpressionAttributeNames: { '#RPK': rpk },
          ExpressionAttributeValues: { ':RPK': { S: pk } },
        })
      ).Items || [];
    const prefixes = (items: Record<string, { S?: string }>[]) =>
      items.map((item) => item.PK.S?.split('#')[0]).sort();
    // `product`: the mutual's row under the product. `user`: the tag's row
    // under the entity. The list and unique rows are found by key.
    expect(
      prefixes(await replicas(ENTITY_REPLICATION_INDEX, 'R1PK', removedPk)),
    ).toEqual(['EMAIL', 'TAG', 'product', 'user']);

    await repo.deleteEntity(USER, first);
    const second = await createUser('gus');

    const removal = (PK: string, OldImage?: Record<string, unknown>) => ({
      eventName: 'REMOVE',
      dynamodb: {
        Keys: { PK: { S: PK }, SK: { S: '#METADATA#' } },
        SequenceNumber: PK,
        OldImage,
      },
    });
    // The entity's removal, then that of the mutual it takes with it.
    for (const event of [
      removal(removedPk, entity.toItem()),
      removal(mutual.mainPk, mutual.toItem()),
    ]) {
      const result = await replicationHandler(container)({
        Records: [event],
      } as never);
      expect(result.batchItemFailures).toEqual([]);
    }

    expect(await replicas(ENTITY_REPLICATION_INDEX, 'R1PK', removedPk)).toEqual(
      [],
    );
    // The list row and the mutual's rows aren't in an index: look by key.
    for (const [PK, SK] of [
      [`LIST#${MockEntityType.USER}`, removedPk],
      [mutual.mainPk, '#METADATA#'],
      [mutual.byFullEntityId, mutual.fullEntityId],
      [mutual.fullEntityId, mutual.byFullEntityId],
    ]) {
      const row = await dynamodbClient.getItem({
        TableName: TABLE_NAME,
        Key: { PK: { S: PK }, SK: { S: SK } },
        ConsistentRead: true,
      });
      expect(row.Item).toBeUndefined();
    }
    expect((await uniqueRow('gus'))?.R1PK?.S).toBe(
      `${MockEntityType.USER}#${second}`,
    );
  });
});
