import {
  type AttributeValue,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineEntity } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { handler as tagHandler } from '../../processors/tag-processor';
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
    [MEMBER]: defineEntity('member', {
      displayName: 'Member',
      fields: {
        name: z.string().optional(),
        username: z.string().optional(),
        email: z.string().optional(),
      },
      unique: ['username'],
      search: ['name'],
      tags: {
        vip: () => [{}],
      },
    }),
    [PRODUCT]: defineEntity('product', {
      displayName: 'Product',
      fields: {
        name: z.string().optional(),
      },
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

/** Runs the tag processor on an event for the entity. */
const tagEvent = async (id: string) => {
  const result = await tagHandler(container)({
    Records: [
      {
        messageId: `tag-${id}-${Date.now()}`,
        body: JSON.stringify({ detail: { entityType: MEMBER, entityId: id } }),
      },
    ],
  } as never);
  expect(result).toMatchObject({ batchItemFailures: [] });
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

  // The new entity's tag event finds the removed entity's tag rows that the
  // first clean-up missed. It writes them again for the new entity, rather
  // than taking them as its own, or the clean-up's retry deletes them.
  it('writes the tags of the new entity again over rows the removed one left', async () => {
    const data = { username: 'cyd', email: 'cyd@example.com' };
    await container.entityRepository.createEntity(
      MEMBER,
      { name: data.username, ...data } as never,
      'm5',
    );
    await tagEvent('m5');
    const { tag, tagOfEntity } = copiesOf('m5', data, 'p1');
    const rows = await Promise.all([tag, tagOfEntity].map(get));
    expect(rows.every(Boolean)).toBe(true);
    const removed = await remove('m5');
    // As if deleting them had failed the first time.
    for (const row of rows) await put(row as Row);

    await aMomentLater();
    const entity = await container.entityRepository.createEntity(
      MEMBER,
      { name: data.username, ...data } as never,
      'm5',
    );
    await tagEvent('m5');
    expect((await get(tag))?.createdAt?.S).toBe(entity.createdAt);
    await replicate('REMOVE', 'm5', removed);

    for (const Key of [tag, tagOfEntity]) {
      expect((await get(Key))?.createdAt?.S).toBe(entity.createdAt);
    }
  });

  // Not rewritten after a deploy: a row from before has no createdAt.
  it("takes a tag row written before tag rows kept the createdAt as the entity's", async () => {
    const data = { username: 'dee', email: 'dee@example.com' };
    await container.entityRepository.createEntity(
      MEMBER,
      { name: data.username, ...data } as never,
      'm6',
    );
    await tagEvent('m6');
    const { tagOfEntity } = copiesOf('m6', data, 'p1');
    await client.updateItem({
      TableName: TABLE_NAME,
      Key: tagOfEntity,
      UpdateExpression: 'REMOVE createdAt',
    });

    const putItem = vi.spyOn(client, 'putItem');
    try {
      await tagEvent('m6');
      const tagWrites = putItem.mock.calls.filter(([input]) =>
        JSON.stringify(input.Item?.SK).includes('vip'),
      );
      expect(tagWrites).toEqual([]);
    } finally {
      putItem.mockRestore();
    }
    expect(await get(tagOfEntity)).toBeDefined();
  });

  // A link is made with its event's time, which can come before the entity
  // it links was created. It keeps that entity's createdAt.
  it('keeps a link to the new entity made from an event published before it was created', async () => {
    await container.entityRepository.createEntity(
      MEMBER,
      { name: 'fay' } as never,
      'm7',
    );
    const removed = await remove('m7');

    await aMomentLater();
    const entity = await container.entityRepository.createEntity(
      MEMBER,
      { name: 'fay' } as never,
      'm7',
    );
    const createdAt = entity.createdAt as string;
    const link = await container.mutualRepository.createMutual(
      PRODUCT,
      'p7',
      {},
      MEMBER,
      'm7',
      {},
      {},
      {
        createAndUpdateDatetime: new Date(Date.parse(createdAt) - 1000),
        entityCreatedAt: createdAt,
      },
    );
    await replicate('REMOVE', 'm7', removed);

    expect(await get(key('product#p7', pkOf('m7')))).toBeDefined();
    expect(await get(link.mainKeys())).toBeDefined();
  });

  // Each copy holds the createdAt of the entity it was written for, so
  // they're told apart whatever the new entity's createdAt.
  it('still deletes what the removed entity left when the new one is given an earlier createdAt', async () => {
    const before = { username: 'gus', email: 'gus@example.com' };
    const after = { username: 'gustav', email: 'gustav@example.com' };
    await container.entityRepository.createEntity(
      MEMBER,
      { name: before.username, ...before } as never,
      'm8',
    );
    const { unique, email } = copiesOf('m8', before, 'p1');
    const rows = await Promise.all([unique, email].map(get));
    const removed = await remove('m8');

    await container.entityRepository.createEntity(
      MEMBER,
      { name: after.username, ...after } as never,
      'm8',
      { createAndUpdateDatetime: new Date('2020-01-01T00:00:00.000Z') },
    );
    // As if deleting them had failed the first time.
    for (const row of rows) await put(row as Row);
    await replicate('REMOVE', 'm8', removed);

    for (const Key of [unique, email]) {
      expect(await get(Key)).toBeUndefined();
    }
    const kept = copiesOf('m8', after, 'p1');
    for (const Key of [kept.list, kept.unique, kept.email]) {
      expect((await get(Key))?.R1PK?.S).toBe(pkOf('m8'));
    }
  });

  // Creating a relationship reads its entities eventually consistently, and
  // a link keeps their createdAt. Right after a delete and a new create, the
  // read can return the deleted entity; the strongly consistent check after
  // the write corrects what the link keeps.
  it('corrects the createdAt a new relationship kept from a lagging read', async () => {
    await container.entityRepository.createEntity(
      PRODUCT,
      { name: 'p10' } as never,
      'p10',
    );
    const entity = await container.entityRepository.createEntity(
      MEMBER,
      { name: 'hal' } as never,
      'm10',
    );
    const repo = container.entityRepository;
    const read = repo.getEntity.bind(repo);
    const getEntity = vi.spyOn(repo, 'getEntity').mockImplementation((async (
      type: EntityType,
      id: string,
      opts?: { consistentRead?: boolean },
    ) => {
      const found = await read(type, id, opts);
      return id === 'm10' && !opts?.consistentRead
        ? Object.assign(Object.create(Object.getPrototypeOf(found)), found, {
            _createdAt: new Date('2020-01-01T00:00:00.000Z'),
          })
        : found;
    }) as never);
    // The correction is tried again after a failure.
    const restampLink = vi
      .spyOn(container.mutualRepository, 'restampLink')
      .mockRejectedValueOnce(new Error('throttled'));
    let restamps = 0;
    try {
      await container.mutualService.createMutual({
        byEntityType: PRODUCT,
        byEntityId: 'p10',
        entityType: MEMBER,
        entityId: 'm10',
        mutualPayload: {},
      } as never);
      restamps = restampLink.mock.calls.length;
    } finally {
      getEntity.mockRestore();
      restampLink.mockRestore();
    }
    expect(restamps).toBe(2);

    const link = await get(key('product#p10', pkOf('m10')));
    expect(link?.entityCreatedAt?.S).toBe(entity.createdAt);
    expect(
      (await get(key(pkOf('m10'), 'product#p10')))?.byEntityCreatedAt?.S,
    ).toBe(entity.createdAt);
    // The relationship's own item agrees.
    expect(
      (await get(key(`MUTUAL#${link?.mutualId?.S}`, '#METADATA#')))
        ?.entityCreatedAt?.S,
    ).toBe(entity.createdAt);
  });

  it('keeps the createdAt of an entity created in the same transaction as its link', async () => {
    await container.entityRepository.createEntity(
      PRODUCT,
      { name: 'p11' } as never,
      'p11',
    );
    await container.transactionService.executeTransaction([
      {
        operation: 'createEntity',
        entityType: MEMBER,
        entityId: 'm11',
        payload: { name: 'ida' },
      },
      {
        operation: 'createMutual',
        byEntityType: PRODUCT,
        byEntityId: 'p11',
        entityType: MEMBER,
        entityId: 'm11',
        payload: {},
      },
    ] as never);

    const createdAt = (await get(mainKey('m11')))?.createdAt?.S;
    expect(createdAt).toBeDefined();
    expect(
      (await get(key('product#p11', pkOf('m11'))))?.entityCreatedAt?.S,
    ).toBe(createdAt);
    expect(
      (await get(key(pkOf('m11'), 'product#p11')))?.byEntityCreatedAt?.S,
    ).toBe(createdAt);
  });

  // A delete can meet the transaction that creates the entity again, after
  // the clean-up looked for one.
  it('keeps the rows of an entity being created again during the clean-up', async () => {
    const id = 'm-race';
    const data = { name: 'Eve', username: 'eve-race' };
    const create = () =>
      container.entityRepository.createEntity(MEMBER, data as never, id);
    const unique = key(`UNIQUE#username#${data.username}`, 'member');
    const list = key('LIST#member', pkOf(id));
    await create();
    const removed = await get(mainKey(id));
    await container.entityRepository.deleteEntity(MEMBER, id);

    const deleteItem = client.deleteItem.bind(client);
    let hasMet = false;
    const spy = vi
      .spyOn(client, 'deleteItem')
      .mockImplementation((async (input: { Key: Row }) => {
        if (hasMet || input.Key.PK.S !== unique.PK.S) {
          return deleteItem(input as never);
        }
        hasMet = true;
        // Its list row is deleted at the same time, and refuses the create
        // until it's gone.
        await vi.waitFor(async () => expect(await get(list)).toBeUndefined());
        await create();
        throw new TransactionConflictException({
          message: 'Transaction is ongoing for the item',
          $metadata: {},
        });
      }) as never);
    try {
      const Records = [
        {
          eventName: 'REMOVE',
          dynamodb: {
            Keys: mainKey(id),
            OldImage: removed,
            SequenceNumber: '1',
          },
        },
      ];
      const first = await replicationHandler(container)({ Records } as never);
      expect(hasMet).toBe(true);
      expect(first.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
      expect(await get(unique)).toBeDefined();
    } finally {
      spy.mockRestore();
    }

    // The record's retry finds the new entity.
    await replicate('REMOVE', id, removed);
    expect((await get(unique))?.R1PK).toEqual({ S: pkOf(id) });
  });
});
