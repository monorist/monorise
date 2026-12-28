import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type Entity as EntityType,
  createEntityConfig,
  createMutualConfig,
} from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as mutualHandler } from '../../processors/mutual-processor';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { publicData } from '../../processors/websocket-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// A relationship's row holds a copy of the other entity's data. Its
// `dataUpdatedAt` is the version of that copy: the entity's `updatedAt` when
// the copy was written. The row's own `updatedAt` can be later, the time the
// link was made, so it can't tell a reader whether the copy is newer than one
// it already has.
const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const ITEM = 'item' as unknown as EntityType;
const BOX = 'box' as unknown as EntityType;

const schema = z.object({ title: z.string() }).partial();
const container = new DependencyContainer({
  EntityConfig: {
    item: createEntityConfig({
      name: 'item',
      displayName: 'Item',
      baseSchema: schema,
    }),
    box: createEntityConfig({
      name: 'box',
      displayName: 'Box',
      baseSchema: schema,
      mutual: {
        mutualSchema: z.object({ itemIds: z.string().array() }).partial(),
        mutualFields: {
          itemIds: {
            entityType: ITEM,
            mutual: createMutualConfig({
              entities: [BOX, ITEM],
              mutualDataSchema: z.object({}),
            }),
          },
        },
      },
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [ITEM, BOX],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = async (event: Published) => {
  published.push(event);
};

type Published = { event: { DetailType: string }; payload: object };
const published: Published[] = [];
const { entityRepository, mutualRepository } = container;
const app = new Hono();
app.route('/', setupCommonRoutes(container));

const later = () => new Promise((resolve) => setTimeout(resolve, 5));

const create = async (type: EntityType, title: string) => {
  const { entityId } = await entityRepository.createEntity(type, { title });
  await later();
  return entityId as string;
};
// The entity's version, as stored.
const stampOf = async (type: EntityType, id: string) =>
  (await entityRepository.getEntity(type, id, { consistentRead: true }))
    .updatedAt as string;
const mainItem = async (type: EntityType, id: string) =>
  (
    await client.getItem({
      TableName: TABLE_NAME,
      Key: { PK: { S: `${type}#${id}` }, SK: { S: '#METADATA#' } },
      ConsistentRead: true,
    })
  ).Item;
const row = async (pk: string, sk: string) => {
  const { Item } = await client.getItem({
    TableName: TABLE_NAME,
    Key: { PK: { S: pk }, SK: { S: sk } },
    ConsistentRead: true,
  });
  return Item && unmarshall(Item);
};
// The box's row of the item holds the item's data; the item's row of the box
// holds the box's.
const rows = async (boxId: string, itemId: string) => ({
  ofItem: await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`),
  ofBox: await row(`${ITEM}#${itemId}`, `${BOX}#${boxId}`),
});

// Changes an entity and replicates the change, as the stream would.
const replicate = async (record: object) => {
  const result = await replicationHandler(container)({
    Records: [record],
  } as never);
  expect(result.batchItemFailures).toEqual([]);
};
const rename = async (type: EntityType, id: string, title: string) => {
  await entityRepository.updateEntity(type, id, { data: { title } });
  const Item = await mainItem(type, id);
  await replicate({
    eventName: 'MODIFY',
    dynamodb: { Keys: { PK: Item?.PK, SK: Item?.SK }, NewImage: Item },
  });
};

const link = (boxId: string, itemId: string) =>
  container.mutualService.createMutual({
    byEntityType: BOX,
    byEntityId: boxId,
    entityType: ITEM,
    entityId: itemId,
    mutualPayload: {},
  } as never);

describe("a relationship row's dataUpdatedAt", () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  }, 60000);

  it("is each copied entity's version when the link is made", async () => {
    const itemId = await create(ITEM, 'old');
    await rename(ITEM, itemId, 'renamed');
    await later();
    const boxId = await create(BOX, 'box');

    const { mutual } = await link(boxId, itemId);

    const { ofItem, ofBox } = await rows(boxId, itemId);
    const itemStamp = await stampOf(ITEM, itemId);
    expect(ofItem?.data.title).toBe('renamed');
    expect(ofItem?.dataUpdatedAt).toBe(itemStamp);
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
    // The row's own updatedAt is the link's, which is later.
    expect(ofItem?.updatedAt > itemStamp).toBe(true);
    expect((await row(mutual.mainPk, '#METADATA#'))?.dataUpdatedAt).toBe(
      itemStamp,
    );
    expect(mutual.toJSON().dataUpdatedAt).toBe(itemStamp);
  });

  it('is in the relationship reads and the live updates', async () => {
    const itemId = await create(ITEM, 'item');
    const boxId = await create(BOX, 'box');
    await link(boxId, itemId);
    const itemStamp = await stampOf(ITEM, itemId);
    const boxStamp = await stampOf(BOX, boxId);

    const one = await app.request(`/mutual/${BOX}/${boxId}/${ITEM}/${itemId}`);
    expect((await one.json()).dataUpdatedAt).toBe(itemStamp);
    const list = await app.request(`/mutual/${BOX}/${boxId}/${ITEM}`);
    expect((await list.json()).entities[0].dataUpdatedAt).toBe(itemStamp);
    const reverse = await app.request(`/mutual/${ITEM}/${itemId}/${BOX}`);
    expect((await reverse.json()).entities[0].dataUpdatedAt).toBe(boxStamp);

    const { Item } = await client.getItem({
      TableName: TABLE_NAME,
      Key: { PK: { S: `${BOX}#${boxId}` }, SK: { S: `${ITEM}#${itemId}` } },
      ConsistentRead: true,
    });
    expect(publicData(Item as never, true).dataUpdatedAt).toBe(itemStamp);
  });

  it('is set by the relationship processor', async () => {
    const itemId = await create(ITEM, 'item');
    const boxId = await create(BOX, 'box');

    const result = await mutualHandler(container)({
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify({
            detail: {
              byEntityType: BOX,
              byEntityId: boxId,
              entityType: ITEM,
              field: 'itemIds',
              mutualIds: [itemId],
              publishedAt: new Date().toISOString(),
            },
          }),
        },
      ],
    } as never);
    expect(result).toEqual({ batchItemFailures: [] });

    const { ofItem, ofBox } = await rows(boxId, itemId);
    expect(ofItem?.dataUpdatedAt).toBe(await stampOf(ITEM, itemId));
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
  });

  it('moves with the copy when the replicator refreshes it', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'box');
    await link(boxId, itemId);
    await later();

    await rename(ITEM, itemId, 'new');

    const { ofItem, ofBox } = await rows(boxId, itemId);
    expect(ofItem?.data.title).toBe('new');
    expect(ofItem?.dataUpdatedAt).toBe(await stampOf(ITEM, itemId));
    // The box's copy wasn't touched.
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
  });

  it('moves with the copy when a new link is brought up to date', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'box');
    // The item changes after the link read it, before the link is written,
    // and the replicator doesn't refresh it.
    const { checkMutualExist } = mutualRepository;
    mutualRepository.checkMutualExist = async (...args) => {
      mutualRepository.checkMutualExist = checkMutualExist;
      await entityRepository.updateEntity(ITEM, itemId, {
        data: { title: 'new' },
      });
      await later();
      return checkMutualExist.apply(mutualRepository, args);
    };

    await link(boxId, itemId);

    const { ofItem } = await rows(boxId, itemId);
    expect(ofItem?.data.title).toBe('new');
    expect(ofItem?.dataUpdatedAt).toBe(await stampOf(ITEM, itemId));
  });

  it('is removed by a refresh with a copy of no known version', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'box');
    const { mutual } = await link(boxId, itemId);

    await mutualRepository.refreshCopy(mutual, 'entity', {
      data: { title: 'unstamped' },
    });

    const { ofItem } = await rows(boxId, itemId);
    expect(ofItem?.data.title).toBe('unstamped');
    expect(ofItem).not.toHaveProperty('dataUpdatedAt');
  });

  it('is set by a transaction, for an entity it creates too', async () => {
    const boxId = await create(BOX, 'box');
    const itemId = `item-${Date.now()}`;

    await container.transactionService.executeTransaction([
      {
        operation: 'createEntity',
        entityType: ITEM,
        entityId: itemId,
        payload: { title: 'made here' },
      },
      {
        operation: 'createMutual',
        byEntityType: BOX,
        byEntityId: boxId,
        entityType: ITEM,
        entityId: itemId,
        payload: {},
      },
    ] as never);

    const { ofItem, ofBox } = await rows(boxId, itemId);
    expect(ofItem?.data.title).toBe('made here');
    expect(ofItem?.dataUpdatedAt).toBe(await stampOf(ITEM, itemId));
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
  });

  // A link's own createdAt, updatedAt and mutualUpdatedAt are its own stamp,
  // taken after it reads its entities, so later than an entity the same
  // transaction creates. Its copies' versions are the entities' stamps, as
  // committed, also when the transaction runs again.
  it('is the stamp a transaction commits each entity with, when it runs again too', async () => {
    const boxId = `box-${Date.now()}`;
    const itemId = `item-${Date.now()}`;
    // Reads take a moment, as they do on AWS.
    const getItem = client.getItem.bind(client);
    const reads = vi.spyOn(client, 'getItem').mockImplementation((async (
      ...args: Parameters<typeof getItem>
    ) => {
      await later();
      return getItem(...args);
    }) as never);
    // The first run meets another write and is cancelled.
    const writes = vi
      .spyOn(client, 'transactWriteItems')
      .mockImplementationOnce((async () => {
        throw new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [{ Code: 'TransactionConflict' }],
        });
      }) as never);

    try {
      await container.transactionService.executeTransaction([
        {
          operation: 'createEntity',
          entityType: BOX,
          entityId: boxId,
          payload: { title: 'box' },
        },
        {
          operation: 'createEntity',
          entityType: ITEM,
          entityId: itemId,
          payload: { title: 'item' },
        },
        {
          operation: 'createMutual',
          byEntityType: BOX,
          byEntityId: boxId,
          entityType: ITEM,
          entityId: itemId,
          payload: {},
        },
      ] as never);
      expect(writes).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
    }

    const { ofItem, ofBox } = await rows(boxId, itemId);
    const itemStamp = await stampOf(ITEM, itemId);
    expect(ofItem?.dataUpdatedAt).toBe(itemStamp);
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
    expect(ofItem?.mutualUpdatedAt > itemStamp).toBe(true);
  });

  it('is the stamp a transaction commits an entity with, for a link its field makes', async () => {
    const itemId = await create(ITEM, 'item');
    const boxId = `box-${Date.now()}`;
    published.length = 0;
    await container.transactionService.executeTransaction([
      {
        operation: 'createEntity',
        entityType: BOX,
        entityId: boxId,
        payload: { title: 'box', itemIds: [itemId] },
      },
    ] as never);
    const linkEvent = published.find(
      ({ event }) => event.DetailType === 'entity-mutual-to-create',
    );

    const result = await mutualHandler(container)({
      Records: [
        {
          messageId: 'm2',
          body: JSON.stringify({ detail: linkEvent?.payload }),
        },
      ],
    } as never);

    expect(result).toEqual({ batchItemFailures: [] });
    const { ofItem, ofBox } = await rows(boxId, itemId);
    expect(ofItem?.dataUpdatedAt).toBe(await stampOf(ITEM, itemId));
    expect(ofBox?.dataUpdatedAt).toBe(await stampOf(BOX, boxId));
  });

  it("isn't set on a row whose copy it doesn't describe", async () => {
    // A relationship update changes only the link's own data.
    const itemId = await create(ITEM, 'item');
    const boxId = await create(BOX, 'box');
    await link(boxId, itemId);
    const before = await rows(boxId, itemId);
    await later();

    await container.mutualService.updateMutual({
      byEntityType: BOX,
      byEntityId: boxId,
      entityType: ITEM,
      entityId: itemId,
      mutualPayload: {},
    } as never);

    const after = await rows(boxId, itemId);
    expect(after.ofItem?.mutualUpdatedAt).not.toBe(
      before.ofItem?.mutualUpdatedAt,
    );
    expect(after.ofItem?.dataUpdatedAt).toBe(before.ofItem?.dataUpdatedAt);
    expect(after.ofBox?.dataUpdatedAt).toBe(before.ofBox?.dataUpdatedAt);
  });
});
