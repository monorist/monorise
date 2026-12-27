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

// Under a full test run's load, LocalStack now and then answers a request
// with an internal error ("unknown error, exception or failure"), as
// DynamoDB can with a 500. Clients retry those.
const isInternalError = (err: unknown) => {
  const { name, $metadata } = (err ?? {}) as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    ($metadata?.httpStatusCode ?? 0) >= 500 ||
    /^Internal(ServerError|Failure)$/.test(name ?? '')
  );
};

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
  const { tableName, client, container, get, renamedUser, replicate } =
    setup('earlier');

  it('refreshes and removes copies', async () => {
    const { pk, record, linkedName } = await renamedUser('ann');
    expect((await replicate(record)).batchItemFailures).toEqual([]);
    expect(await linkedName()).toBe('after');

    await client.deleteItem({
      TableName: tableName,
      Key: record.dynamodb.Keys,
    });
    const removal = {
      eventName: 'REMOVE',
      dynamodb: { ...record.dynamodb, OldImage: record.dynamodb.NewImage },
    };
    expect((await replicate(removal)).batchItemFailures).toEqual([]);
    expect(await get('product#p1', pk)).toBeUndefined();
    expect(await get('LIST#user', pk)).toBeUndefined();
  });

  it("finds a connection's subscriptions", async () => {
    const ws = container.websocketRepository;
    await ws.createSubscription('SUB#EPHEMERAL#room', 'c1', {});
    expect(await ws.querySubscriptionsByConnectionId('c1')).toHaveLength(1);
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

    const indexes = async () =>
      (await client.describeTable({ TableName: tableName })).Table
        ?.GlobalSecondaryIndexes ?? [];
    // Tried again after an internal error, unless that request made the
    // index all the same.
    for (let attempt = 1; ; attempt++) {
      try {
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
        break;
      } catch (err) {
        if (!isInternalError(err) || attempt === 5) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500));
        if ((await indexes()).length > 0) break;
      }
    }
    await vi.waitFor(
      async () => {
        expect((await indexes())[0]?.IndexStatus).toBe('ACTIVE');
      },
      { timeout: 20000, interval: 250 },
    );

    // Lambda retries a failed record until it goes through. A retry can
    // also fail on an internal error, and is tried again, as it would be.
    await vi.waitFor(
      async () => {
        expect((await replicate(record)).batchItemFailures).toEqual([]);
      },
      { timeout: 10000, interval: 500 },
    );
    expect(await linkedName()).toBe('after');
  }, 60000);
});
