import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

// A lookup by unique field reads the UNIQUE# row's copy of the entity, which
// replication updates after each write. `?latest=true` reads the entity the
// row points to, strongly consistently, as `?latest=true` on a get by ID does.
// (Replication doesn't run in these tests, so the row's copy stays as created.)
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();

const container = new DependencyContainer({
  EntityConfig: createMockEntityConfig() as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: Object.values(MockEntityType) as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const USER = MockEntityType.USER as unknown as EntityType;

const send = async (method: string, path: string, body?: object) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};

const createUser = async (username: string) =>
  (await send('POST', `/entity/${USER}`, { name: 'Before', username })).body
    .entityId as string;

describe('?latest=true on a lookup by unique field', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it("reads the entity's latest write, not the row's copy", async () => {
    const id = await createUser('kestrel');
    expect(
      (await send('PATCH', `/entity/${USER}/${id}`, { name: 'After' })).status,
    ).toBe(200);

    const plain = await send('GET', `/entity/${USER}/unique/username/kestrel`);
    expect(plain.body.data.name).toBe('Before');

    const latest = await send(
      'GET',
      `/entity/${USER}/unique/username/kestrel?latest=true`,
    );
    expect(latest.status).toBe(200);
    expect(latest.body.entityId).toBe(id);
    expect(latest.body.data.name).toBe('After');
  });

  it('follows a value to the entity that holds it now', async () => {
    const id = await createUser('falcon');
    expect(
      (await send('PATCH', `/entity/${USER}/${id}`, { username: 'merlin' }))
        .status,
    ).toBe(200);

    const moved = await send(
      'GET',
      `/entity/${USER}/unique/username/falcon?latest=true`,
    );
    expect(moved.status).toBe(404);

    const latest = await send(
      'GET',
      `/entity/${USER}/unique/username/merlin?latest=true`,
    );
    expect(latest.status).toBe(200);
    expect(latest.body.entityId).toBe(id);
  });

  it('answers 404 for a value no entity holds', async () => {
    const { status, body } = await send(
      'GET',
      `/entity/${USER}/unique/username/nobody?latest=true`,
    );
    expect(status).toBe(404);
    expect(body.code).toBe('ENTITY_NOT_FOUND');
  });

  it('reads both rows strongly consistently, and only for `true`', async () => {
    await createUser('osprey');
    const reads = async (path: string) => {
      const query = vi.spyOn(dynamodbClient, 'query');
      const getItem = vi.spyOn(dynamodbClient, 'getItem');
      await send('GET', path);
      const consistent = [...query.mock.calls, ...getItem.mock.calls].map(
        ([input]) => input.ConsistentRead === true,
      );
      query.mockRestore();
      getItem.mockRestore();
      return consistent;
    };

    expect(await reads(`/entity/${USER}/unique/username/osprey`)).toEqual([
      false,
    ]);
    expect(
      await reads(`/entity/${USER}/unique/username/osprey?latest=true`),
    ).toEqual([true, true]);
    expect(
      await reads(`/entity/${USER}/unique/username/osprey?latest=1`),
    ).toEqual([false]);
  });
});
