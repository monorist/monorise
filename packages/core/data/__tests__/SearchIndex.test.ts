import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { ENTITY_REPLICATION_INDEX } from '../../configs/service.config';
import {
  StreamHandler,
  createDynamoDbClient,
  createReplicationHandler,
  createStreamClient,
  createTestTable,
  deleteTestTable,
  getTableName,
  waitForStreamReady,
} from '../../helpers/test/test-utils';
import { handler as searchReindexHandler } from '../../processors/search-index-processor';
import type { DependencyContainer } from '../../services/DependencyContainer';
import { EntityRepository } from '../Entity';
import { SearchRepository } from '../Search';

const MEMBER = 'member' as unknown as EntityType;

const entityConfig = {
  [MEMBER]: createEntityConfig({
    name: MEMBER,
    displayName: 'Member',
    baseSchema: z
      .object({ name: z.string(), email: z.string(), age: z.number() })
      .partial(),
    search: { fields: [{ field: 'name' }, { field: 'email' }] },
  }),
} as unknown as ConstructorParameters<typeof EntityRepository>[0];

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const streamClient = createStreamClient();
const streamHandler = new StreamHandler(
  TABLE_NAME,
  dynamodbClient,
  streamClient,
);
const entityRepository = new EntityRepository(
  entityConfig,
  TABLE_NAME,
  dynamodbClient,
  [],
);
const searchRepository = new SearchRepository(
  entityConfig,
  TABLE_NAME,
  dynamodbClient,
  entityRepository,
);
const replicationHandler = createReplicationHandler(
  TABLE_NAME,
  dynamodbClient,
  searchRepository,
);

// Runs stream records through the replication processor until `done`.
const processStream = async (done: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const records = await streamHandler.getNextRecords();
    await replicationHandler({ Records: records ?? [] });
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('stream records did not arrive');
};

const searchRows = async (client = dynamodbClient, TableName = TABLE_NAME) =>
  (
    await client.query({
      TableName,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': { S: `SEARCH#${MEMBER}` } },
      ConsistentRead: true,
    })
  ).Items ?? [];

const searchRowWords = async (entityId: string) =>
  (await searchRows())
    .filter((item) => item.R1PK.S === `${MEMBER}#${entityId}`)
    .map((item) => item.SK.S?.split('#')[0]);

const search = async (query: string) =>
  (await searchRepository.searchEntities(MEMBER, query)).items.map(
    (item) => item.data.name,
  );

describe('search index', () => {
  let johnId: string;
  let janeId: string;

  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient, { enableStream: true });
    await waitForStreamReady(TABLE_NAME, dynamodbClient, streamClient);
    await streamHandler.initialize();
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('indexes a created entity from the stream', async () => {
    johnId = (
      await entityRepository.createEntity(MEMBER, {
        name: 'John Doe',
        email: 'john.doe@mail.com',
      })
    ).entityId as string;
    janeId = (
      await entityRepository.createEntity(MEMBER, {
        name: 'Jane Roe',
        email: 'jane@example.com',
      })
    ).entityId as string;

    await processStream(async () => (await searchRowWords(janeId)).length > 0);

    expect(await searchRowWords(johnId)).toEqual([
      'com',
      'doe',
      'john',
      'mail',
    ]);
    expect(await searchRowWords(janeId)).toEqual([
      'com',
      'example',
      'jane',
      'roe',
    ]);
  }, 20000);

  it('scans until the index is marked ready', async () => {
    expect(
      await searchRepository.isIndexReady(
        MEMBER,
        searchRepository.searchConfig(MEMBER)!,
      ),
    ).toBe(false);
    expect(await search('john do')).toEqual(['John Doe']);
  });

  it('marks the index ready after a reindex, then reads it', async () => {
    const container = {
      config: { EntityConfig: entityConfig },
      searchRepository,
      entityRepository,
    } as unknown as DependencyContainer;
    const run = searchReindexHandler(
      container,
      async (event) => run(event),
      async () => {},
    );

    await run({ action: 'start' });

    expect(await searchRepository.getIndexState(MEMBER)).toMatchObject({
      state: 'ready',
    });
    expect(await search('john do')).toEqual(['John Doe']);
    expect(await search('example@mail.com')).toEqual([]);
    expect(await search('jane@example.com')).toEqual(['Jane Roe']);
    expect(await search('"doe john"')).toEqual([]);
  }, 20000);

  it('follows updates: new words added, old ones removed, data kept current', async () => {
    await entityRepository.updateEntity(MEMBER, johnId, {
      data: { name: 'John Smith', email: 'js@mail.com' },
    });

    await processStream(async () =>
      (await searchRowWords(johnId)).includes('smith'),
    );

    expect(await searchRowWords(johnId)).toEqual([
      'com',
      'john',
      'js',
      'mail',
      'smith',
    ]);
    expect(await search('smith')).toEqual(['John Smith']);
    // the "john" row was kept and got the new data from replication
    expect(await search('john')).toEqual(['John Smith']);
    expect(await search('doe')).toEqual([]);
  }, 20000);

  it('removes the rows with the entity', async () => {
    await entityRepository.deleteEntity(MEMBER, janeId);

    await processStream(
      async () => (await searchRowWords(janeId)).length === 0,
    );

    expect(await search('jane')).toEqual([]);
  }, 20000);

  it('keeps its rows out of the replication index', async () => {
    const { Items } = await dynamodbClient.query({
      TableName: TABLE_NAME,
      IndexName: ENTITY_REPLICATION_INDEX,
      KeyConditionExpression: 'R1PK = :pk',
      ExpressionAttributeValues: { ':pk': { S: `${MEMBER}#${johnId}` } },
    });
    expect(await searchRowWords(johnId)).not.toEqual([]);
    expect(Items).toEqual([]);
  });
});

describe('search rows after the search config changed', () => {
  const TABLE = getTableName();
  const client = createDynamoDbClient();
  const repositories = (search?: object) => {
    const config = {
      [MEMBER]: { ...(entityConfig as never)[MEMBER], search },
    } as unknown as typeof entityConfig;
    const entities = new EntityRepository(config, TABLE, client, []);
    const rows = new SearchRepository(config, TABLE, client, entities);
    const container = {
      config: { EntityConfig: config },
      searchRepository: rows,
      entityRepository: entities,
    } as unknown as DependencyContainer;
    const run = searchReindexHandler(
      container,
      async (event) => run(event),
      async () => {},
    );
    return { entities, rows, run };
  };
  const byName = repositories({ fields: [{ field: 'name' }] });
  const byEmail = repositories({ fields: [{ field: 'email' }] });
  const unindexed = repositories();

  const keys = async () =>
    (await searchRows(client, TABLE)).map((item) => item.SK.S).sort();
  const create = async (entityId: string, name: string, email: string) => {
    return byName.entities.createEntity(MEMBER, { name, email }, entityId);
  };

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await createTestTable(TABLE, client);
    await create('a1', 'ann bee', 'ann@x1');
    await create('c2', 'cat', 'cat@x2');
  }, 60000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await deleteTestTable(TABLE, client);
  }, 60000);

  it('writes missing rows and deletes those of deleted entities and dropped words', async () => {
    const gone = await create('d3', 'dan', 'dan@x3');
    await byName.run({ action: 'start' });
    expect(await keys()).toEqual(['ann#a1', 'bee#a1', 'cat#c2', 'dan#d3']);

    // Deleted with its rows left: say, once the replicator only knew the
    // words of the new config.
    await byName.entities.deleteEntity(MEMBER, gone.entityId as string);
    await byEmail.run({ action: 'start' });

    expect(await keys()).toEqual(['ann#a1', 'cat#c2', 'x1#a1', 'x2#c2']);
    expect(await byEmail.rows.getIndexState(MEMBER)).toMatchObject({
      state: 'ready',
    });
    const found = await byEmail.rows.searchEntities(MEMBER, 'x1');
    expect(found.items.map((item) => item.entityId)).toEqual(['a1']);
  });

  it('brings an outdated row up to date', async () => {
    await byEmail.entities.updateEntity(MEMBER, 'c2', {
      data: { name: 'cat two' } as never,
    });
    const names = async () =>
      (await searchRows(client, TABLE))
        .filter((item) => item.SK.S?.endsWith('#c2'))
        .map((item) => item.data.M?.name.S);
    expect(await names()).toEqual(['cat', 'cat']);

    await byEmail.run({ action: 'start', force: true });
    expect(await names()).toEqual(['cat two', 'cat two']);
  });

  it('writes nothing when the rows are already right', async () => {
    const put = vi.spyOn(client, 'putItem');
    const remove = vi.spyOn(client, 'deleteItem');
    await byEmail.run({ action: 'start', force: true });

    // The marker only.
    expect(put).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    put.mockRestore();
    remove.mockRestore();
  });

  it('leaves a row the stream wrote for a newer change', async () => {
    const batchGetItem = client.batchGetItem.bind(client);
    const spy = vi.spyOn(client, 'batchGetItem').mockImplementationOnce((async (
      input: never,
    ) => {
      const read = await batchGetItem(input);
      // The entity's words change once the sweep has read them.
      const newer = await byEmail.entities.updateEntity(MEMBER, 'c2', {
        data: { email: 'zed@x2' } as never,
      });
      await byEmail.rows.writeRows(newer, ['zed', 'late'], ['cat']);
      return read;
    }) as never);
    const cat = await byEmail.entities.getEntity(MEMBER, 'c2');
    await byEmail.rows.writeRows(cat, ['late', 'stale'], []);

    await byEmail.rows.sweepRows(MEMBER, byEmail.rows.searchConfig(MEMBER));
    spy.mockRestore();

    // `late`, written again meanwhile, stays; `stale` goes.
    expect((await keys()).filter((key) => key?.endsWith('#c2'))).toEqual([
      'late#c2',
      'x2#c2',
      'zed#c2',
    ]);
  });

  it('reads an entity again rather than take it for a deleted one', async () => {
    await byEmail.run({ action: 'start', force: true });
    const before = await keys();
    const spy = vi
      .spyOn(client, 'batchGetItem')
      .mockImplementationOnce((async (input: { RequestItems: object }) => ({
        Responses: {},
        UnprocessedKeys: input.RequestItems,
      })) as never);

    await byEmail.rows.sweepRows(MEMBER, byEmail.rows.searchConfig(MEMBER));
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();

    expect(await keys()).toEqual(before);
  });

  it('leaves its page alone if a newer config took over meanwhile', async () => {
    const before = await keys();
    await unindexed.rows.sweepRows(
      MEMBER,
      undefined,
      undefined,
      async () => false,
    );
    expect(await keys()).toEqual(before);
  });

  it('goes through every page', async () => {
    const cat = await byEmail.entities.getEntity(MEMBER, 'c2');
    const words = Array.from({ length: 230 }, (_, i) => `old${i}`);
    await byEmail.rows.writeRows(cat, words, []);

    await byEmail.run({ action: 'start', force: true });
    expect(await keys()).toEqual(['ann#a1', 'x1#a1', 'x2#c2', 'zed#c2']);
  }, 20000);

  // What the docs say to do after the replicator lost a change.
  it("removes a deleted entity's rows a lost change left, on a forced rebuild", async () => {
    await create('f4', 'Fanny Bob', 'fanny@x4');
    await byName.run({ action: 'start' });
    // Neither change reaches the replicator.
    await byName.entities.updateEntity(MEMBER, 'f4', {
      data: { name: 'Bob' } as never,
    });
    await byName.entities.deleteEntity(MEMBER, 'f4');
    const found = async () =>
      (await byName.rows.searchEntities(MEMBER, 'fan')).items.length;
    expect(await found()).toBe(1);

    await byName.run({ action: 'start', force: true });
    expect(await found()).toBe(0);
    await byEmail.run({ action: 'start' });
  });

  it('deletes every row, and the marker, once the type has no search', async () => {
    await unindexed.run({ action: 'start' });
    expect(await keys()).toEqual([]);
    expect(await unindexed.rows.getIndexState(MEMBER)).toBeUndefined();

    // The same config as before is built again in full.
    await byEmail.run({ action: 'start' });
    expect(await keys()).toEqual(['ann#a1', 'x1#a1', 'x2#c2', 'zed#c2']);
  });
});

// Search rows aren't in the replication index. Their keys are known from the
// entity's words, so the replicator reaches them anyway.
describe('search rows, which the replication index does not list', () => {
  const LAGGING_TABLE = getTableName();
  const client = createDynamoDbClient();
  const entities = new EntityRepository(
    entityConfig,
    LAGGING_TABLE,
    client,
    [],
  );
  const rows = new SearchRepository(
    entityConfig,
    LAGGING_TABLE,
    client,
    entities,
  );
  const replicate = createReplicationHandler(LAGGING_TABLE, client, rows);
  const ID = 'm1';
  const KEYS = { PK: { S: `${MEMBER}#${ID}` }, SK: { S: '#METADATA#' } };

  const image = (age: number, name: string) => ({
    ...KEYS,
    entityType: { S: MEMBER as unknown as string },
    entityId: { S: ID },
    data: { M: { name: { S: name }, age: { N: `${age}` } } },
    createdAt: { S: '2026-01-01T00:00:00.000Z' },
    updatedAt: { S: `2026-01-01T00:00:0${age}.000Z` },
  });
  const change = (
    eventName: string,
    OldImage?: ReturnType<typeof image>,
    NewImage?: ReturnType<typeof image>,
  ) => ({ eventName, dynamodb: { Keys: KEYS, OldImage, NewImage } });
  const run = async (...Records: ReturnType<typeof change>[]) => {
    const result = await replicate({ Records } as never);
    expect(result.batchItemFailures).toEqual([]);
  };
  // Each stored word, with the `age` its copy of the entity holds.
  const stored = async () => {
    const items = await searchRows(client, LAGGING_TABLE);
    return Object.fromEntries(
      items.map((item) => [
        item.SK.S?.split('#')[0],
        Number(item.data.M?.age.N),
      ]),
    );
  };

  beforeAll(async () => {
    await createTestTable(LAGGING_TABLE, client);
    // Any index query lists nothing, so a row can only be reached by key.
    const query = client.query.bind(client);
    vi.spyOn(client, 'query').mockImplementation((async (input: {
      IndexName?: string;
    }) => (input.IndexName ? { Items: [] } : query(input as never))) as never);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(LAGGING_TABLE, client);
  }, 60000);

  it('get the next change, in a later batch or the same one', async () => {
    await run(change('INSERT', undefined, image(1, 'ann')));
    await run(change('MODIFY', image(1, 'ann'), image(2, 'ann')));
    expect(await stored()).toEqual({ ann: 2 });

    // `bee` is added by the first change, and only kept by the second.
    await run(
      change('MODIFY', image(2, 'ann'), image(3, 'ann bee')),
      change('MODIFY', image(3, 'ann bee'), image(4, 'ann bee')),
    );
    expect(await stored()).toEqual({ ann: 4, bee: 4 });
  });

  it("don't outlive the entity", async () => {
    await run(change('REMOVE', image(4, 'ann bee')));
    expect(await stored()).toEqual({});
  });
});
