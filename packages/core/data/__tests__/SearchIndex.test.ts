import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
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

const searchRowWords = async (entityId: string) =>
  (await searchRepository.existingWords(MEMBER, entityId)).sort();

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
    const run = searchReindexHandler(container, async (event) => run(event));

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

  it('drops rows the current config would not write when reindexing', async () => {
    const john = await entityRepository.getEntity(MEMBER, johnId);
    await searchRepository.writeRows(john, ['stale'], []);
    expect(await searchRowWords(johnId)).toContain('stale');

    await searchRepository.reindexEntity(
      MEMBER,
      johnId,
      searchRepository.searchConfig(MEMBER)!,
    );

    expect(await searchRowWords(johnId)).toEqual([
      'com',
      'john',
      'js',
      'mail',
      'smith',
    ]);
  });
});

// The replicator finds an entity's copies through an index that lags, so it
// can miss a search row written just before. Its key is known from the
// entity's words, so the row is reached anyway.
describe('search rows the replication index does not list yet', () => {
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
    const { Items } = await client.query({
      TableName: LAGGING_TABLE,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': { S: `SEARCH#${MEMBER}` } },
      ConsistentRead: true,
    });
    return Object.fromEntries(
      (Items ?? []).map((item) => [
        item.SK.S?.split('#')[0],
        Number(item.data.M?.age.N),
      ]),
    );
  };

  beforeAll(async () => {
    await createTestTable(LAGGING_TABLE, client);
    // LocalStack's indexes don't lag, so these list nothing at all.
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
