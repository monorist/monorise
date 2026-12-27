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

// An entity's list and unique-value rows stay out of ENTITY_REPLICATION_INDEX.
// The replicator finds them by key. The index holds only keys, so refreshing
// the copies that are in it doesn't write it either.

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: createMockEntityConfig() as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: Object.values(MockEntityType) as unknown as EntityType[],
  EmailAuthEnabledEntities: [MockEntityType.USER as unknown as EntityType],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);

const USER = MockEntityType.USER as unknown as EntityType;
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;
type Row = Record<string, AttributeValue>;

const pkOf = (id: string) => `${MockEntityType.USER}#${id}`;
const mainKey = (id: string) => ({
  PK: { S: pkOf(id) },
  SK: { S: '#METADATA#' },
});
const listKey = (id: string) => ({
  PK: { S: `LIST#${MockEntityType.USER}` },
  SK: { S: pkOf(id) },
});
const uniqueKey = (username: string) => ({
  PK: { S: `UNIQUE#username#${username}` },
  SK: { S: MockEntityType.USER },
});
const emailKey = (id: string, email: string) => ({
  PK: { S: `EMAIL#${email}` },
  SK: { S: pkOf(id) },
});
const get = async (Key: Row) =>
  (await client.getItem({ TableName: TABLE_NAME, Key, ConsistentRead: true }))
    .Item;
const nameIn = async (Key: Row) => (await get(Key))?.data?.M?.name?.S;

const create = async (username: string) => {
  const entity = await container.entityRepository.createEntity(USER, {
    name: 'before',
    username,
    email: `${username}@example.com`,
  } as never);
  return entity.entityId as string;
};
const indexed = async (id: string) =>
  (
    (
      await client.query({
        TableName: TABLE_NAME,
        IndexName: ENTITY_REPLICATION_INDEX,
        KeyConditionExpression: 'R1PK = :pk',
        ExpressionAttributeValues: { ':pk': { S: pkOf(id) } },
      })
    ).Items ?? []
  ).map((item) => item.PK.S?.split('#')[0]);

const replicate = async (
  eventName: string,
  id: string,
  OldImage?: Row,
  NewImage?: Row,
) => {
  const result = await replicationHandler(container)({
    Records: [
      {
        eventName,
        dynamodb: {
          Keys: mainKey(id),
          OldImage,
          NewImage,
          SequenceNumber: '1',
        },
      },
    ],
  } as never);
  expect(result.batchItemFailures).toEqual([]);
};
/** Updates the entity, then runs the replicator on the change. */
const change = async (id: string, data: Record<string, unknown>) => {
  const old = await get(mainKey(id));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await container.entityRepository.updateEntity(USER, id, {
    data: data as never,
  });
  await replicate('MODIFY', id, old, await get(mainKey(id)));
};
/** Removes only the main row, as TTL does, then runs the replicator. */
const expire = async (id: string) => {
  const old = await get(mainKey(id));
  await client.deleteItem({ TableName: TABLE_NAME, Key: mainKey(id) });
  await replicate('REMOVE', id, old);
};

describe("an entity's copies and the replication index", () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);
  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  });

  it('keeps the list and unique rows out of the index, still marked with their owner', async () => {
    const id = await create('ann');

    expect(await indexed(id)).toEqual(['EMAIL']);
    expect((await get(listKey(id)))?.R1PK?.S).toBe(pkOf(id));
    expect((await get(uniqueKey('ann')))?.R1PK?.S).toBe(pkOf(id));
  });

  it('refreshes them by key', async () => {
    const id = await create('bob');
    await change(id, { name: 'after' });

    expect(await nameIn(listKey(id))).toBe('after');
    expect(await nameIn(uniqueKey('bob'))).toBe('after');
    expect(await nameIn(emailKey(id, 'bob@example.com'))).toBe('after');
  });

  it('refreshes a unique row after the value moved', async () => {
    const id = await create('cat');
    await change(id, { username: 'cat2' });
    await change(id, { name: 'after' });

    expect(await get(uniqueKey('cat'))).toBeUndefined();
    expect(await nameIn(uniqueKey('cat2'))).toBe('after');
  });

  it("never writes or deletes a unique row that is another entity's", async () => {
    const id = await create('dan');
    const other = 'user#other';
    await client.updateItem({
      TableName: TABLE_NAME,
      Key: uniqueKey('dan'),
      UpdateExpression: 'SET R1PK = :other',
      ExpressionAttributeValues: { ':other': { S: other } },
    });

    await change(id, { name: 'after' });
    expect(await nameIn(listKey(id))).toBe('after');
    expect(await nameIn(uniqueKey('dan'))).toBe('before');

    await expire(id);
    expect((await get(uniqueKey('dan')))?.R1PK?.S).toBe(other);
  });

  it('deletes every copy when the entity goes', async () => {
    const id = await create('eve');
    await expire(id);

    expect(await get(listKey(id))).toBeUndefined();
    expect(await get(uniqueKey('eve'))).toBeUndefined();
    expect(await get(emailKey(id, 'eve@example.com'))).toBeUndefined();
  });

  // An email row keeps its key when the email changes, so it can't be found
  // from the entity's data. Left behind, it would hold the address for good.
  it('deletes the email row of an entity whose email changed', async () => {
    const id = await create('fay');
    await change(id, { email: 'new@example.com' });
    await expire(id);

    expect(await get(emailKey(id, 'fay@example.com'))).toBeUndefined();
  });

  it('refreshes and deletes rows an older version put in the index', async () => {
    const id = await create('gil');
    for (const Key of [listKey(id), uniqueKey('gil')]) {
      await client.updateItem({
        TableName: TABLE_NAME,
        Key,
        UpdateExpression: 'SET R1SK = :sk',
        ExpressionAttributeValues: { ':sk': Key.PK },
      });
    }
    expect((await indexed(id)).sort()).toEqual(['EMAIL', 'LIST', 'UNIQUE']);

    await change(id, { name: 'after' });
    expect(await nameIn(listKey(id))).toBe('after');
    expect(await nameIn(uniqueKey('gil'))).toBe('after');

    await expire(id);
    expect(await get(listKey(id))).toBeUndefined();
    expect(await get(uniqueKey('gil'))).toBeUndefined();
  });

  it('removes the relationships of a removed entity', async () => {
    const id = await create('hal');
    const mutual = await container.mutualRepository.createMutual(
      PRODUCT,
      'p1',
      {},
      USER,
      id,
      {},
    );
    await expire(id);

    expect(await get(mutual.mainKeys())).toBeUndefined();
    expect(
      await get({
        PK: { S: mutual.byFullEntityId },
        SK: { S: mutual.fullEntityId },
      }),
    ).toBeUndefined();
  });

  it("doesn't write the index when it refreshes copies", async () => {
    const id = await create('ivy');
    const entity = await container.entityRepository.getEntity(USER, id);
    await container.tagRepository.createTag({ tagName: 'vip', entity });
    await container.mutualRepository.createMutual(
      PRODUCT,
      'p2',
      {},
      USER,
      id,
      {},
    );

    const updateItem = client.updateItem.bind(client);
    const onIndexes: string[][] = [];
    const spy = vi.spyOn(client, 'updateItem').mockImplementation((async (
      input: object,
    ) => {
      const output = await updateItem({
        ...input,
        ReturnConsumedCapacity: 'INDEXES',
      } as never);
      onIndexes.push(
        Object.keys(output.ConsumedCapacity?.GlobalSecondaryIndexes ?? {}),
      );
      return output;
    }) as never);
    try {
      await change(id, { name: 'after' });
    } finally {
      spy.mockRestore();
    }

    // The email, tag and product rows, at least.
    expect(onIndexes.length).toBeGreaterThanOrEqual(5);
    expect(onIndexes.flat()).toEqual([]);
  });

  it('keeps a field set to null in every copy, as the entity does', async () => {
    const id = await create('jay');
    await change(id, { city: null });
    await change(id, { username: 'jay2', role: null });

    const { data } = (await get(mainKey(id))) as Row;
    expect(data.M?.city).toEqual({ NULL: true });
    expect(data.M?.role).toEqual({ NULL: true });
    for (const Key of [listKey(id), uniqueKey('jay2')]) {
      expect((await get(Key))?.data).toEqual(data);
    }
  });

  // The change's unique-value row copies the entity as read before the
  // change committed. A write that started earlier, so has an earlier stamp,
  // can commit in between.
  it('makes a unique row a change wrote match the entity, after a write that landed during the change', async () => {
    const id = await create('kit');
    const old = await get(mainKey(id));
    const repo = container.entityRepository;
    const started = Date.now();
    const read = repo.getEntity.bind(repo);
    const spy = vi
      .spyOn(repo, 'getEntity')
      .mockImplementationOnce(async (...args) => {
        const entity = await read(...args);
        await repo.updateEntity(USER, id, {
          data: { city: null } as never,
          updatedAt: new Date(started + 10).toISOString(),
        });
        return entity;
      });
    try {
      await repo.updateEntity(USER, id, {
        data: { username: 'kit2' } as never,
        updatedAt: new Date(started + 20).toISOString(),
      });
    } finally {
      spy.mockRestore();
    }
    const entity = (await get(mainKey(id))) as Row;
    expect(entity.data.M?.city).toEqual({ NULL: true });

    await replicate('MODIFY', id, old, entity);
    const row = await get(uniqueKey('kit2'));
    expect(row?.data).toEqual(entity.data);
    expect(row?.updatedAt).toEqual(entity.updatedAt);
  });
});
