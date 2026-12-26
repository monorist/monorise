import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { ENTITY_REPLICATION_INDEX } from '../../configs/service.config';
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

const USER = MockEntityType.USER as unknown as EntityType;
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;

const setup = (indexes: 'earlier' | 'none') => {
  const tableName = getTableName();
  const client = createDynamoDbClient();
  const container = new DependencyContainer({
    EntityConfig: createMockEntityConfig() as unknown as Record<
      EntityType,
      ReturnType<typeof createEntityConfig>
    >,
    AllowedEntityTypes: [USER, PRODUCT],
    EmailAuthEnabledEntities: [],
    tableName,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test injection
  (container as any)._instanceCache.set('DynamoDB', client);
  beforeAll(() => createTestTable(tableName, client, { indexes }), 60000);
  afterAll(() => deleteTestTable(tableName, client));

  const get = async (PK: string, SK: string) =>
    (
      await client.getItem({
        TableName: tableName,
        Key: { PK: { S: PK }, SK: { S: SK } },
        ConsistentRead: true,
      })
    ).Item as Record<string, AttributeValue> | undefined;

  /** A user linked to product `p1`, and renamed. */
  const renamedUser = async (username: string) => {
    const user = await container.entityRepository.createEntity(USER, {
      name: 'before',
      username,
    } as never);
    const pk = `user#${user.entityId}`;
    await container.mutualRepository.createMutual(
      PRODUCT,
      'p1',
      {},
      USER,
      user.entityId as string,
      user.data,
    );
    const OldImage = await get(pk, '#METADATA#');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await container.entityRepository.updateEntity(
      USER,
      user.entityId as string,
      { data: { name: 'after' } as never },
    );
    const record = {
      eventName: 'MODIFY',
      dynamodb: {
        Keys: { PK: { S: pk }, SK: { S: '#METADATA#' } },
        OldImage,
        NewImage: await get(pk, '#METADATA#'),
        SequenceNumber: '1',
      },
    };
    const linkedName = async () =>
      (await get('product#p1', pk))?.data?.M?.name?.S;
    return { pk, record, linkedName };
  };
  const replicate = (record: object) =>
    replicationHandler(container)({ Records: [record] } as never);

  return { tableName, client, container, get, renamedUser, replicate };
};

describe('a table whose indexes have their earlier names and projection', () => {
  const { container, get, renamedUser, replicate } = setup('earlier');

  it('refreshes and removes copies', async () => {
    const { pk, record, linkedName } = await renamedUser('ann');
    expect((await replicate(record)).batchItemFailures).toEqual([]);
    expect(await linkedName()).toBe('after');

    const removal = {
      eventName: 'REMOVE',
      dynamodb: { ...record.dynamodb, OldImage: record.dynamodb.NewImage },
    };
    expect((await replicate(removal)).batchItemFailures).toEqual([]);
    expect(await get('product#p1', pk)).toBeUndefined();
    expect(await get('LIST#user', pk)).toBeUndefined();
  });

  it("finds a connection's subscriptions and an entity's search words", async () => {
    const ws = container.websocketRepository;
    await ws.createSubscription('SUB#EPHEMERAL#room', 'c1', {});
    expect(await ws.querySubscriptionsByConnectionId('c1')).toHaveLength(1);

    const user = await container.entityRepository.createEntity(USER, {
      name: 'Bee',
      username: 'bee',
    } as never);
    await container.searchRepository.writeRows(user, ['bee'], []);
    expect(
      await container.searchRepository.existingWords(
        USER,
        user.entityId as string,
      ),
    ).toEqual(['bee']);
  });
});

// A deploy deletes the replaced indexes before it builds the new ones.
describe('a table whose indexes are being replaced', () => {
  const { tableName, client, renamedUser, replicate } = setup('none');

  it('fails the change, and copies it on a retry once the index is there', async () => {
    const { record, linkedName } = await renamedUser('cat');

    const logs = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
    ];
    const result = await replicate(record);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
    for (const log of logs) log.mockRestore();
    expect(await linkedName()).toBe('before');

    await client.updateTable({
      TableName: tableName,
      AttributeDefinitions: ['PK', 'SK', 'R1PK', 'R1SK'].map(
        (AttributeName) => ({ AttributeName, AttributeType: 'S' }),
      ),
      GlobalSecondaryIndexUpdates: [
        {
          Create: {
            IndexName: ENTITY_REPLICATION_INDEX,
            KeySchema: [
              { AttributeName: 'R1PK', KeyType: 'HASH' },
              { AttributeName: 'R1SK', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
        },
      ],
    });
    await vi.waitFor(
      async () => {
        const { Table } = await client.describeTable({ TableName: tableName });
        expect(Table?.GlobalSecondaryIndexes?.[0].IndexStatus).toBe('ACTIVE');
      },
      { timeout: 20000, interval: 250 },
    );

    expect((await replicate(record)).batchItemFailures).toEqual([]);
    expect(await linkedName()).toBe('after');
  }, 30000);
});
