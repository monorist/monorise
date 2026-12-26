import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type Entity as EntityType,
  createEntityConfig,
  searchConfigHash,
} from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// The replication indexes hold only keys, and are only how the replicator
// finds copies. Clients read the copies themselves, from the table, so every
// list and lookup still answers with the entity's full, current data.

const MEMBER = 'member' as unknown as EntityType;
const TEAM = 'team' as unknown as EntityType;
const EntityConfig = {
  member: createEntityConfig({
    name: 'member',
    displayName: 'Member',
    baseSchema: z
      .object({ name: z.string(), handle: z.string(), bio: z.string() })
      .partial(),
    uniqueFields: ['handle'],
    search: { fields: [{ field: 'name' }] },
  }),
  team: createEntityConfig({
    name: 'team',
    displayName: 'Team',
    baseSchema: z.object({ title: z.string() }).partial(),
  }),
};

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: EntityConfig as never,
  AllowedEntityTypes: [MEMBER, TEAM],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);
const app = new Hono();
app.route('/', setupCommonRoutes(container));

beforeAll(async () => {
  await createTestTable(TABLE_NAME, client);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, client);
});

it('answers every list and lookup with the full, current data after an update', async () => {
  const { searchRepository } = container;
  const config = searchRepository.searchConfig(MEMBER);
  if (!config) throw new Error('member has no search config');
  // So a search reads the word index instead of scanning.
  await searchRepository.markIndexBuilding(MEMBER, searchConfigHash(config));
  await searchRepository.markIndexReady(MEMBER, searchConfigHash(config));

  const member = await container.entityRepository.createEntity(MEMBER, {
    name: 'Ann',
    handle: 'ann',
    bio: 'before',
  } as never);
  const id = member.entityId as string;
  const Keys = { PK: { S: `member#${id}` }, SK: { S: '#METADATA#' } };
  const image = async () =>
    (
      await client.getItem({
        TableName: TABLE_NAME,
        Key: Keys,
        ConsistentRead: true,
      })
    ).Item as Record<string, AttributeValue>;
  const replicate = async (eventName: string, dynamodb: object) => {
    const result = await replicationHandler(container)({
      Records: [{ eventName, dynamodb: { Keys, ...dynamodb } }],
    } as never);
    expect(result.batchItemFailures).toEqual([]);
  };

  const created = await image();
  await replicate('INSERT', { NewImage: created });
  await container.tagRepository.createTag({
    tagName: 'status',
    group: 'active',
    entity: member,
  } as never);
  await container.mutualRepository.createMutual(
    TEAM,
    't1',
    {},
    MEMBER,
    id,
    member.data,
    { role: 'lead' },
  );

  await new Promise((resolve) => setTimeout(resolve, 5));
  await container.entityRepository.updateEntity(MEMBER, id, {
    data: { bio: 'after' } as never,
  });
  await replicate('MODIFY', { OldImage: created, NewImage: await image() });

  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: a response body
    return (await res.json()) as any;
  };
  const current = await get(`/entity/member/${id}`);
  const expected = {
    entityId: id,
    data: { name: 'Ann', handle: 'ann', bio: 'after' },
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
  };
  expect(current).toMatchObject(expected);

  for (const path of [
    '/entity/member',
    '/entity/member?query=ann',
    '/tag/member/status?group=active',
  ]) {
    const body = await get(path);
    const data = body.data ?? body.entities;
    expect(data, path).toHaveLength(1);
    expect(data[0], path).toMatchObject(expected);
  }
  expect(await get('/entity/member/unique/handle/ann')).toMatchObject(expected);

  const { entities: links } = await get('/mutual/team/t1/member');
  expect(links).toHaveLength(1);
  // A link's `createdAt` is its own.
  expect(links[0]).toMatchObject({
    entityId: id,
    data: expected.data,
    mutualData: { role: 'lead' },
    updatedAt: current.updatedAt,
  });
});
