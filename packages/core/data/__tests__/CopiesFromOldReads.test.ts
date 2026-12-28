import { TransactionConflictException } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type Entity as EntityType,
  createEntityConfig,
  createMutualConfig,
} from '../../../base';
import {
  createDynamoDbClient,
  createReplicationHandler,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as mutualHandler } from '../../processors/mutual-processor';
import { handler as tagHandler } from '../../processors/tag-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// A tag row and a relationship's rows are copies of an entity, written from a
// read of it made a moment earlier. When the entity changes in between, the
// replicator runs for that change before the copy exists, so nothing
// refreshes the copy unless its writer notices.
const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const ITEM = 'item' as unknown as EntityType;
const BOX = 'box' as unknown as EntityType;

// Runs once, between a processor's read of the entity and its write.
let betweenReadAndWrite: (() => Promise<void>) | undefined;
const runBetween = async () => {
  const run = betweenReadAndWrite;
  betweenReadAndWrite = undefined;
  await run?.();
};

const schema = z.object({ title: z.string() }).partial();
const container = new DependencyContainer({
  EntityConfig: {
    item: createEntityConfig({
      name: 'item',
      displayName: 'Item',
      baseSchema: schema,
      tags: [
        {
          name: 'all',
          processor: async () => {
            await runBetween();
            return [{ group: 'everything' }];
          },
        },
      ],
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
            // An item that can never be linked.
            mutualDataProcessor: (_ids: string[], link: any) => {
              if (link.data.title === 'unlinkable') throw new Error('refused');
              return {};
            },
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
(container as any)._publishEvent = async () => {};

const { entityRepository, mutualRepository } = container;
const replicate = createReplicationHandler(TABLE_NAME, client);

// Changes an entity and replicates the change, as the stream would.
const rename = async (type: EntityType, id: string, title: string) => {
  await entityRepository.updateEntity(type, id, { data: { title } });
  const { Item } = await client.getItem({
    TableName: TABLE_NAME,
    Key: { PK: { S: `${type}#${id}` }, SK: { S: '#METADATA#' } },
    ConsistentRead: true,
  });
  await replicate({
    Records: [
      {
        eventName: 'MODIFY',
        dynamodb: { Keys: { PK: Item?.PK, SK: Item?.SK }, NewImage: Item },
      },
    ],
  } as never);
};
const create = async (type: EntityType, title: string) =>
  (await entityRepository.createEntity(type, { title })).entityId as string;
const send = async (
  handler: typeof tagHandler | typeof mutualHandler,
  detail: object,
) => {
  const messageId = `${Math.random()}`;
  const result = await handler(container)({
    Records: [{ messageId, body: JSON.stringify({ detail }) }],
  } as never);
  expect(result).toEqual({ batchItemFailures: [] });
};

// Changes the item after a new link's entities are read, before the link is
// stamped, without replicating it. Resolves to the changed item.
const changeBeforeStamp = (itemId: string) =>
  new Promise<unknown>((resolveItem) => {
    const { checkMutualExist } = mutualRepository;
    mutualRepository.checkMutualExist = async (...args) => {
      mutualRepository.checkMutualExist = checkMutualExist;
      await entityRepository.updateEntity(ITEM, itemId, {
        data: { title: 'new' },
      });
      const { Item } = await client.getItem({
        TableName: TABLE_NAME,
        Key: { PK: { S: `${ITEM}#${itemId}` }, SK: { S: '#METADATA#' } },
        ConsistentRead: true,
      });
      resolveItem(Item);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return checkMutualExist.apply(mutualRepository, args);
    };
  });

describe('a copy written from a read the entity has since outrun', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  }, 60000);

  it("a tag row gets the entity's newer data", async () => {
    const id = await create(ITEM, 'old');
    betweenReadAndWrite = () => rename(ITEM, id, 'new');

    await send(tagHandler, { entityType: ITEM, entityId: id });
    // The change's own event, which finds the tag already there.
    await send(tagHandler, { entityType: ITEM, entityId: id });

    const { items } = await container.tagRepository.listTags({
      entityType: ITEM,
      tagName: 'all',
      group: 'everything',
    });
    expect(
      items.filter((item) => item.entityId === id).map((i) => i.data.title),
    ).toEqual(['new']);
  });

  it.each([
    ['the linked entity', ITEM],
    ['the entity whose field it is', BOX],
  ])('a new link gets newer data of %s', async (_name, changed) => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    // The link's first write waits for the change.
    const { createMutual } = mutualRepository;
    mutualRepository.createMutual = async (...args: never[]) => {
      mutualRepository.createMutual = createMutual;
      await rename(changed, changed === ITEM ? itemId : boxId, 'new');
      return createMutual.apply(mutualRepository, args as never);
    };

    await send(mutualHandler, {
      byEntityType: BOX,
      byEntityId: boxId,
      entityType: ITEM,
      field: 'itemIds',
      mutualIds: [itemId],
      publishedAt: new Date().toISOString(),
    });

    const [byType, byId, type] =
      changed === ITEM ? [BOX, boxId, ITEM] : [ITEM, itemId, BOX];
    const { items } = await mutualRepository.listEntitiesByEntity(
      byType,
      byId,
      type,
      { consistentRead: true },
    );
    expect(items.map((link) => (link.data as any).title)).toEqual(['new']);
  });

  // Here the replicator runs after the link is written and finds it, so only
  // the stamp can stop it.
  it('a link made through the API is refreshed by a change it was read before', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    const changed = changeBeforeStamp(itemId);
    await container.mutualService.createMutual({
      byEntityType: BOX,
      byEntityId: boxId,
      entityType: ITEM,
      entityId: itemId,
      mutualPayload: {},
    } as never);
    await replicate({
      Records: [{ eventName: 'MODIFY', dynamodb: { NewImage: await changed } }],
    } as never);

    const { items } = await mutualRepository.listEntitiesByEntity(
      BOX,
      boxId,
      ITEM,
      { consistentRead: true },
    );
    expect(items.map((link) => (link.data as any).title)).toEqual(['new']);
  });

  it('a link made in a transaction gets newer data', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    changeBeforeStamp(itemId);
    await container.transactionService.executeTransaction([
      {
        operation: 'createMutual',
        byEntityType: BOX,
        byEntityId: boxId,
        entityType: ITEM,
        entityId: itemId,
        payload: {},
      },
    ] as never);

    const { items } = await mutualRepository.listEntitiesByEntity(
      BOX,
      boxId,
      ITEM,
      { consistentRead: true },
    );
    expect(items.map((link) => (link.data as any).title)).toEqual(['new']);
  });

  it('a tag row of an entity deleted meanwhile is removed', async () => {
    const id = await create(ITEM, 'doomed');
    betweenReadAndWrite = async () => {
      await entityRepository.deleteEntity(ITEM, id);
    };

    await send(tagHandler, { entityType: ITEM, entityId: id });

    const { items } = await container.tagRepository.listTags({
      entityType: ITEM,
      tagName: 'all',
      group: 'everything',
    });
    expect(items.map((item) => item.entityId)).not.toContain(id);
  });

  it('a refresh leaves a copy the replicator made newer', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    const { mutual } = await container.mutualService.createMutual({
      byEntityType: BOX,
      byEntityId: boxId,
      entityType: ITEM,
      entityId: itemId,
      mutualPayload: {},
    } as never);
    const outrun = await entityRepository.getEntity(ITEM, itemId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await rename(ITEM, itemId, 'newest');

    await mutualRepository.refreshCopy(mutual, 'entity', outrun);

    const { items } = await mutualRepository.listEntitiesByEntity(
      BOX,
      boxId,
      ITEM,
      { consistentRead: true },
    );
    expect(items.map((link) => (link.data as any).title)).toEqual(['newest']);
  });

  const linkEvent = (boxId: string, mutualIds: string[]) => ({
    byEntityType: BOX,
    byEntityId: boxId,
    entityType: ITEM,
    field: 'itemIds',
    mutualIds,
    publishedAt: new Date().toISOString(),
  });
  const attempt = (detail: object) =>
    mutualHandler(container)({
      Records: [{ messageId: 'm', body: JSON.stringify({ detail }) }],
    } as never);
  const link = (boxId: string, itemId: string) =>
    container.mutualService.createMutual({
      byEntityType: BOX,
      byEntityId: boxId,
      entityType: ITEM,
      entityId: itemId,
      mutualPayload: {},
    } as never);
  // Runs `change` right before the processor's first link is written.
  const beforeFirstLink = (change: () => Promise<unknown>) => {
    const { createMutual } = mutualRepository;
    mutualRepository.createMutual = async (...args: never[]) => {
      mutualRepository.createMutual = createMutual;
      await change();
      return createMutual.apply(mutualRepository, args as never);
    };
  };
  const row = async (pk: string, sk: string) =>
    (
      await client.getItem({
        TableName: TABLE_NAME,
        Key: { PK: { S: pk }, SK: { S: sk } },
        ConsistentRead: true,
      })
    ).Item;

  it('a new link gets newer data though another in its event keeps failing', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    beforeFirstLink(() => rename(ITEM, itemId, 'new'));

    const { batchItemFailures } = await attempt(
      linkEvent(boxId, [itemId, await create(ITEM, 'unlinkable')]),
    );

    expect(batchItemFailures).toHaveLength(1);
    const made = await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`);
    expect(made?.data.M?.title.S).toBe('new');
  });

  it('a failed refresh is logged when its event fails for another reason', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    beforeFirstLink(() => rename(ITEM, itemId, 'new'));
    const { refreshCopy } = mutualRepository;
    mutualRepository.refreshCopy = async () => {
      throw new Error('refresh failed');
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await attempt(linkEvent(boxId, [itemId, await create(ITEM, 'unlinkable')]));
    const messages = logged.mock.calls.flat().map(String);
    logged.mockRestore();
    mutualRepository.refreshCopy = refreshCopy;

    expect(messages.join('\n')).toContain('refresh failed');
  });

  it("a retry doesn't rewrite a link that's up to date", async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    const event = linkEvent(boxId, [itemId, await create(ITEM, 'unlinkable')]);
    const rows = () =>
      Promise.all([
        row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`),
        row(`${ITEM}#${itemId}`, `${BOX}#${boxId}`),
      ]);

    await attempt(event);
    const before = await rows();
    await attempt(event);

    expect(before.every(Boolean)).toBe(true);
    expect(await rows()).toEqual(before);
  });

  it.each([
    ['linked entity', ITEM],
    ['entity whose field it is', BOX],
  ])(
    'a new link is removed when its %s was deleted meanwhile',
    async (_name, type) => {
      const itemId = await create(ITEM, 'old');
      const boxId = await create(BOX, 'old');
      beforeFirstLink(() =>
        entityRepository.deleteEntity(type, type === ITEM ? itemId : boxId),
      );
      const removed: string[] = [];
      const { removeLink } = mutualRepository;
      mutualRepository.removeLink = async (made) => {
        removed.push(made.mainPk);
        return removeLink.call(mutualRepository, made);
      };

      await send(mutualHandler, linkEvent(boxId, [itemId]));
      mutualRepository.removeLink = removeLink;

      expect(await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`)).toBeUndefined();
      expect(await row(`${ITEM}#${itemId}`, `${BOX}#${boxId}`)).toBeUndefined();
      expect(removed).toHaveLength(1);
      expect(await row(removed[0], '#METADATA#')).toBeUndefined();
    },
  );

  it('links made in one transaction read an entity they share once', async () => {
    const boxId = await create(BOX, 'box');
    const itemIds = await Promise.all(
      ['a', 'b', 'c'].map((title) => create(ITEM, title)),
    );
    const { getEntity } = entityRepository;
    let reads = 0;
    entityRepository.getEntity = ((...args: never[]) => {
      const [, , opts] = args as unknown as [
        unknown,
        unknown,
        { consistentRead?: boolean } | undefined,
      ];
      if (opts?.consistentRead) reads += 1;
      return getEntity.apply(entityRepository, args as never);
    }) as never;

    await container.transactionService.executeTransaction(
      itemIds.map((entityId) => ({
        operation: 'createMutual',
        byEntityType: BOX,
        byEntityId: boxId,
        entityType: ITEM,
        entityId,
        payload: {},
      })) as never,
    );
    entityRepository.getEntity = getEntity;

    // Each link's preparation reads both its entities (6), as a link keeps
    // their createdAt. The check after the commit reads each entity once (4).
    expect(reads).toBe(10);
  });

  it('a refresh leaves a deleted link as it is', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    const { mutual } = await link(boxId, itemId);
    await mutualRepository.deleteMutual(BOX, boxId, ITEM, itemId);
    const deleted = await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`);
    await entityRepository.updateEntity(ITEM, itemId, {
      data: { title: 'new' },
    });

    await mutualRepository.refreshCopy(
      mutual,
      'entity',
      await entityRepository.getEntity(ITEM, itemId),
    );

    expect(await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`)).toEqual(deleted);
  });

  it('a refresh that meets another write is tried again', async () => {
    const itemId = await create(ITEM, 'old');
    const boxId = await create(BOX, 'old');
    changeBeforeStamp(itemId);
    // LocalStack never reports a conflict, so the first refresh fails here.
    const { refreshCopy } = mutualRepository;
    mutualRepository.refreshCopy = async () => {
      mutualRepository.refreshCopy = refreshCopy;
      throw new TransactionConflictException({ message: '', $metadata: {} });
    };

    await link(boxId, itemId);

    const made = await row(`${BOX}#${boxId}`, `${ITEM}#${itemId}`);
    expect(made?.data.M?.title.S).toBe('new');
  });
});
