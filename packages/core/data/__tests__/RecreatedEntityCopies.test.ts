import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// An entity deleted and created again under the same id has copies with the
// same owner (R1PK) as the removed one's. The replicator's clean-up of the
// removal can run after the new entity is there: Lambda runs a record again
// when it, or one before it in its batch, failed. It must then delete only
// what the removed entity left, and keep the new one's copies.

const MEMBER = 'member' as unknown as EntityType;
const PRODUCT = 'product' as unknown as EntityType;

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: {
    [MEMBER]: createEntityConfig({
      name: MEMBER,
      displayName: 'Member',
      baseSchema: z
        .object({ name: z.string(), username: z.string(), email: z.string() })
        .partial(),
      uniqueFields: ['username'],
      search: { fields: [{ field: 'name' }] },
    }),
    [PRODUCT]: createEntityConfig({
      name: PRODUCT,
      displayName: 'Product',
      baseSchema: z.object({ name: z.string() }).partial(),
    }),
  } as unknown as ConstructorParameters<
    typeof DependencyContainer
  >[0]['EntityConfig'],
  AllowedEntityTypes: [MEMBER, PRODUCT],
  EmailAuthEnabledEntities: [MEMBER],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);

type Row = Record<string, AttributeValue>;
const pkOf = (id: string) => `member#${id}`;
const key = (PK: string, SK: string) => ({ PK: { S: PK }, SK: { S: SK } });
const mainKey = (id: string) => key(pkOf(id), '#METADATA#');
const get = async (Key: Row) =>
  (await client.getItem({ TableName: TABLE_NAME, Key, ConsistentRead: true }))
    .Item;
const put = (Item: Row) => client.putItem({ TableName: TABLE_NAME, Item });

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

type Data = { username: string; email: string };

/** Each of the entity's rows apart from its own, by key. */
const copiesOf = (id: string, data: Data, product: string) => ({
  list: key('LIST#member', pkOf(id)),
  unique: key(`UNIQUE#username#${data.username}`, 'member'),
  email: key(`EMAIL#${data.email}`, pkOf(id)),
  search: key('SEARCH#member', `${data.username}#${id}`),
  tag: key('TAG#member#vip', pkOf(id)),
  tagOfEntity: key(pkOf(id), 'TAG#member#vip'),
  link: key(`product#${product}`, pkOf(id)),
});

/**
 * Creates the entity and the copies the processors write for it: search
 * rows, a tag and a relationship with `product`. Returns the relationship's
 * own key.
 */
const createWithCopies = async (id: string, data: Data, product: string) => {
  const entity = await container.entityRepository.createEntity(
    MEMBER,
    { name: data.username, ...data } as never,
    id,
  );
  await replicate('INSERT', id, undefined, await get(mainKey(id)));
  await container.tagRepository.createTag({ tagName: 'vip', entity });
  const mutual = await container.mutualRepository.createMutual(
    PRODUCT,
    product,
    {},
    MEMBER,
    id,
    entity.data,
  );
  return mutual.mainKeys();
};

/** Deletes the entity, and runs the replicator on the removal once. */
const remove = async (id: string) => {
  const removed = await get(mainKey(id));
  await container.entityRepository.deleteEntity(MEMBER, id);
  await replicate('REMOVE', id, removed);
  return removed;
};

// Created at a later millisecond than the removed entity.
const aMomentLater = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('an entity created again under the id of a removed one', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);
  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  });

  it("keeps the new entity's copies when the removal runs again", async () => {
    const data = { username: 'ann', email: 'ann@example.com' };
    await createWithCopies('m1', data, 'p1');
    const removed = await remove('m1');
    for (const Key of Object.values(copiesOf('m1', data, 'p1'))) {
      expect(await get(Key)).toBeUndefined();
    }

    await aMomentLater();
    const relationship = await createWithCopies('m1', data, 'p2');
    await replicate('REMOVE', 'm1', removed);

    for (const [name, Key] of Object.entries(copiesOf('m1', data, 'p2'))) {
      expect({ [name]: (await get(Key))?.R1PK?.S }).toEqual({
        [name]: pkOf('m1'),
      });
    }
    expect(await get(relationship)).toBeDefined();
    // The unique value is still the new entity's.
    await expect(
      container.entityRepository.createEntity(
        MEMBER,
        { name: 'other', username: 'ann', email: 'x@example.com' } as never,
        'm2',
      ),
    ).rejects.toMatchObject({ code: StandardErrorCode.UNIQUE_VALUE_EXISTS });
  });

  it('still deletes what the removed entity left behind', async () => {
    const before = { username: 'bob', email: 'bob@example.com' };
    const after = { username: 'bobby', email: 'bobby@example.com' };
    const relationship = await createWithCopies('m3', before, 'p1');
    // Its rows the new entity won't have, as they were before the removal.
    const { list, ...others } = copiesOf('m3', before, 'p1');
    const leftBehind = [...Object.values(others), relationship];
    const rows = await Promise.all(leftBehind.map(get));
    const removed = await remove('m3');

    await aMomentLater();
    await container.entityRepository.createEntity(
      MEMBER,
      { name: after.username, ...after } as never,
      'm3',
    );
    await container.mutualRepository.createMutual(
      PRODUCT,
      'p2',
      {},
      MEMBER,
      'm3',
      {},
    );
    // As if deleting them had failed the first time.
    for (const row of rows) await put(row as Row);
    await replicate('REMOVE', 'm3', removed);

    for (const Key of leftBehind) {
      expect(await get(Key)).toBeUndefined();
    }
    const kept = copiesOf('m3', after, 'p2');
    for (const Key of [kept.list, kept.unique, kept.email, kept.link]) {
      expect((await get(Key))?.R1PK?.S).toBe(pkOf('m3'));
    }
  });
});
