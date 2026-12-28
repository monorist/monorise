import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';
import {
  type Entity as EntityType,
  createEntityConfig,
  createMutualConfig,
} from '../../../base';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler } from '../../processors/mutual-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// A relationship event can name an entity deleted since. No retry can link
// it, so the event must finish, not end up in the dead-letter queue.
const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const type = (name: string) => name as unknown as EntityType;
const ITEM = type('item');
const BOX = type('box');
const SHELF = type('shelf');
const SLOT = type('slot');

const schema = z.object({ title: z.string() }).partial();
const field = (from: EntityType, asEntity?: object) => ({
  mutualSchema: z.object({ itemIds: z.string().array() }).partial(),
  mutualFields: {
    itemIds: {
      entityType: ITEM,
      mutual: createMutualConfig({
        entities: [from, ITEM],
        ...(asEntity ? { asEntity } : { mutualDataSchema: z.object({}) }),
      } as never),
    },
  },
});
const slot = createEntityConfig({
  name: 'slot',
  displayName: 'Slot',
  baseSchema: schema,
});
const container = new DependencyContainer({
  EntityConfig: {
    item: createEntityConfig({
      name: 'item',
      displayName: 'Item',
      baseSchema: schema,
    }),
    // Links to items plainly.
    box: createEntityConfig({
      name: 'box',
      displayName: 'Box',
      baseSchema: schema,
      mutual: field(BOX),
    } as never),
    // Each of its links to an item is a slot entity too.
    shelf: createEntityConfig({
      name: 'shelf',
      displayName: 'Shelf',
      baseSchema: schema,
      mutual: field(SHELF, slot),
    } as never),
    slot,
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [ITEM, BOX, SHELF, SLOT],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
type Sent = { event: any; payload: any };
let sent: Sent[] = [];
let failSending: ((e: Sent) => boolean) | undefined;
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = async (e: Sent) => {
  if (failSending?.(e)) throw new Error('not sent');
  sent.push(e);
};

const { entityRepository, mutualRepository } = container;
const create = async (entityType: EntityType) =>
  (await entityRepository.createEntity(entityType, { title: 'x' }))
    .entityId as string;
const event = (from: EntityType, fromId: string, mutualIds: string[]) => ({
  byEntityType: from,
  byEntityId: fromId,
  entityType: ITEM,
  field: 'itemIds',
  mutualIds,
  publishedAt: new Date().toISOString(),
});
const run = async (detail: object) =>
  (
    await handler(container)({
      Records: [{ messageId: 'm', body: JSON.stringify({ detail }) }],
    } as never)
  ).batchItemFailures;
const linkedItems = async (from: EntityType, fromId: string) =>
  (
    await mutualRepository.listEntitiesByEntity(from, fromId, ITEM, {
      consistentRead: true,
    })
  ).items.map((link) => link.entityId);

describe('a relationship event naming an entity that no longer exists', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  }, 60000);

  beforeEach(() => {
    sent = [];
    failSending = undefined;
    vi.restoreAllMocks();
  });

  it.each([
    ['a plain link', BOX],
    ['an asEntity link', SHELF],
  ])('finishes for %s, and links the others', async (_name, from) => {
    const [fromId, kept, deleted] = await Promise.all([
      create(from),
      create(ITEM),
      create(ITEM),
    ]);
    await entityRepository.deleteEntity(ITEM, deleted);

    expect(await run(event(from, fromId, [deleted, kept]))).toEqual([]);
    expect(await linkedItems(from, fromId)).toEqual([kept]);
  });

  it.each([
    ['a plain link', BOX],
    ['an asEntity link', SHELF],
  ])(
    'finishes for %s when the entity it is about is the one gone',
    async (_name, from) => {
      const [fromId, itemId] = await Promise.all([create(from), create(ITEM)]);
      await entityRepository.deleteEntity(from, fromId);

      expect(await run(event(from, fromId, [itemId]))).toEqual([]);
      expect(await linkedItems(from, fromId)).toEqual([]);
    },
  );

  it('finishes on a retry when the item was deleted after an asEntity link was made', async () => {
    const [shelfId, itemId] = await Promise.all([create(SHELF), create(ITEM)]);
    const detail = event(SHELF, shelfId, [itemId]);
    // The first attempt makes the link and its slot, then fails.
    failSending = (e) => e.payload.entityType === SLOT;
    expect(await run(detail)).toHaveLength(1);
    expect(await linkedItems(SHELF, shelfId)).toEqual([itemId]);
    failSending = undefined;
    await entityRepository.deleteEntity(ITEM, itemId);

    expect(await run(detail)).toEqual([]);
    expect(await linkedItems(SHELF, shelfId)).toEqual([]);
  });

  it('removes a link an earlier attempt made when the entity it is about is gone', async () => {
    const [boxId, itemId] = await Promise.all([create(BOX), create(ITEM)]);
    const detail = event(BOX, boxId, [itemId]);
    const box = await entityRepository.getEntity(BOX, boxId);
    const item = await entityRepository.getEntity(ITEM, itemId);
    await entityRepository.deleteEntity(BOX, boxId);
    // An attempt that wrote its link after the delete, then crashed.
    await mutualRepository.createMutual(
      BOX,
      boxId,
      box.data,
      ITEM,
      itemId,
      item.data,
      {},
      { createAndUpdateDatetime: new Date(detail.publishedAt) },
    );

    expect(await run(detail)).toEqual([]);
    expect(await linkedItems(BOX, boxId)).toEqual([]);
  });

  // The entity is deleted after Core read it, just before the link is saved.
  const deleteBeforeWrite = (itemId: string) => {
    const write = client.transactWriteItems.bind(client);
    vi.spyOn(client, 'transactWriteItems').mockImplementationOnce((async (
      input: never,
    ) => {
      await entityRepository.deleteEntity(ITEM, itemId);
      return write(input);
    }) as never);
  };
  const linkBy = {
    'the API': (shelfId: string, itemId: string) =>
      container.mutualService.createMutual({
        byEntityType: SHELF,
        byEntityId: shelfId,
        entityType: ITEM,
        entityId: itemId,
        mutualPayload: { title: 'x' },
      } as never),
    'a transaction': (shelfId: string, itemId: string) =>
      container.transactionService.executeTransaction([
        {
          operation: 'createMutual',
          byEntityType: SHELF,
          byEntityId: shelfId,
          entityType: ITEM,
          entityId: itemId,
          payload: { title: 'x' },
        },
      ] as never),
  };
  const types = () => sent.map((e) => e.event.DetailType).sort();

  describe.each(Object.entries(linkBy))('a link made by %s', (_name, link) => {
    it("isn't announced when it was removed at once", async () => {
      const [shelfId, itemId] = await Promise.all([
        create(SHELF),
        create(ITEM),
      ]);
      deleteBeforeWrite(itemId);

      await link(shelfId, itemId);

      expect(await linkedItems(SHELF, shelfId)).toEqual([]);
      expect(types()).toEqual([]);
    });

    it('is announced when it stays, or could not be checked', async () => {
      const [shelfId, first, second] = await Promise.all([
        create(SHELF),
        create(ITEM),
        create(ITEM),
      ]);
      await link(shelfId, first);
      const announced = types();
      expect(announced).toHaveLength(2);
      expect(announced).toContain('entity-created');

      sent = [];
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(container.mutualService, 'refreshNewLinks').mockRejectedValue(
        new Error('throttled'),
      );
      await link(shelfId, second);
      expect(types()).toEqual(announced);
    });
  });

  it("isn't announced in a transaction even when another link's check fails", async () => {
    const [shelfId, gone, unread] = await Promise.all([
      create(SHELF),
      create(ITEM),
      create(ITEM),
    ]);
    deleteBeforeWrite(gone);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const getEntity = entityRepository.getEntity.bind(entityRepository);
    // The link's preparation reads it first; the check after the commit fails.
    let unreadReads = 0;
    vi.spyOn(entityRepository, 'getEntity').mockImplementation((async (
      entityType: EntityType,
      id: string,
      opts?: { consistentRead?: boolean },
    ) => {
      if (id === unread && opts?.consistentRead && ++unreadReads > 1) {
        throw new Error('throttled');
      }
      return getEntity(entityType, id, opts);
    }) as never);

    await container.transactionService.executeTransaction(
      [gone, unread].map((entityId) => ({
        operation: 'createMutual',
        byEntityType: SHELF,
        byEntityId: shelfId,
        entityType: ITEM,
        entityId,
        payload: { title: 'x' },
      })) as never,
    );

    expect(types()).toHaveLength(2);
    expect(
      sent.flatMap(({ payload }) =>
        payload.entityType === ITEM ? [payload.entityId] : [],
      ),
    ).toEqual([unread]);
  });

  it('reads only the fields a listing asks for, by any name', async () => {
    const [boxId, itemId] = await Promise.all([create(BOX), create(ITEM)]);
    await run(event(BOX, boxId, [itemId]));

    const { items } = await mutualRepository.listEntitiesByEntity(
      BOX,
      boxId,
      ITEM,
      {
        ProjectionExpression: 'entityId, #data.title',
        ExpressionAttributeNames: { '#data': 'data' },
      },
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ entityId: itemId, data: { title: 'x' } });
    expect(items[0].byData).toBeUndefined();
  });

  it('logs which relationship was skipped', async () => {
    const [boxId, itemId] = await Promise.all([create(BOX), create(ITEM)]);
    await entityRepository.deleteEntity(ITEM, itemId);
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await run(event(BOX, boxId, [itemId]));

    expect(warned).toHaveBeenCalledWith(expect.any(String), {
      missing: `item ${itemId}`,
      byEntityType: BOX,
      byEntityId: boxId,
      field: 'itemIds',
    });
  });

  it("finishes for a transaction's relationship field", async () => {
    const itemId = await create(ITEM);
    await entityRepository.deleteEntity(ITEM, itemId);
    await container.transactionService.executeTransaction([
      {
        operation: 'createEntity',
        entityType: BOX,
        payload: { title: 'x', itemIds: [itemId] },
      },
    ] as never);
    const linking = sent.find((e) => e.payload.field === 'itemIds');

    expect(linking).toBeDefined();
    expect(await run(linking?.payload)).toEqual([]);
  });

  it.each([
    ['the item', ITEM],
    ['the box', BOX],
  ])(
    'still links when an eventually consistent read misses %s',
    async (_name, missed) => {
      const [boxId, itemId] = await Promise.all([create(BOX), create(ITEM)]);
      const getEntity = entityRepository.getEntity.bind(entityRepository);
      vi.spyOn(entityRepository, 'getEntity').mockImplementation((async (
        entityType: EntityType,
        id: string,
        opts?: { consistentRead?: boolean },
      ) => {
        if (entityType === missed && !opts?.consistentRead) {
          throw new StandardError(StandardErrorCode.ENTITY_IS_UNDEFINED, '');
        }
        return getEntity(entityType, id, opts);
      }) as never);

      expect(await run(event(BOX, boxId, [itemId]))).toEqual([]);
      expect(await linkedItems(BOX, boxId)).toEqual([itemId]);
    },
  );

  it('still fails when an entity could not be read', async () => {
    const [boxId, itemId] = await Promise.all([create(BOX), create(ITEM)]);
    const getEntity = entityRepository.getEntity.bind(entityRepository);
    vi.spyOn(entityRepository, 'getEntity').mockImplementation((async (
      entityType: EntityType,
      ...rest: [string]
    ) => {
      if (entityType === ITEM) throw new Error('throttled');
      return getEntity(entityType, ...rest);
    }) as never);

    expect(await run(event(BOX, boxId, [itemId]))).toHaveLength(1);
  });
});
