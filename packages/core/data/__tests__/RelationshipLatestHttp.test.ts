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

// `?latest=true` reads the latest write: a strongly consistent read, as it is
// on an entity get. A check made right after a link was created, or a route
// that writes per-link values back from a list, needs it.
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
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;

// Whether each query the request made read strongly consistently.
const consistency = async (path: string) => {
  const query = vi.spyOn(dynamodbClient, 'query');
  const res = await app.request(path);
  const reads = query.mock.calls.map(
    ([input]) => input.ConsistentRead === true,
  );
  query.mockRestore();
  return { status: res.status, body: await res.json(), reads };
};

describe('?latest=true on relationship reads', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
    await container.mutualRepository.createMutual(
      USER,
      'u-latest',
      {},
      PRODUCT,
      'p-latest',
      { name: 'Kestrel' },
      {},
    );
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('reads a single relationship strongly consistently', async () => {
    const plain = await consistency(
      `/mutual/${USER}/u-latest/${PRODUCT}/p-latest`,
    );
    expect(plain.status).toBe(200);
    expect(plain.reads).toEqual([false]);

    const latest = await consistency(
      `/mutual/${USER}/u-latest/${PRODUCT}/p-latest?latest=true`,
    );
    expect(latest.status).toBe(200);
    expect(latest.body.entityId).toBe('p-latest');
    expect(latest.reads).toEqual([true]);
  });

  it('reads a relationship list strongly consistently', async () => {
    const plain = await consistency(`/mutual/${USER}/u-latest/${PRODUCT}`);
    expect(plain.reads).toEqual([false]);

    const latest = await consistency(
      `/mutual/${USER}/u-latest/${PRODUCT}?latest=true`,
    );
    expect(latest.status).toBe(200);
    expect(
      latest.body.entities.map((e: { entityId: string }) => e.entityId),
    ).toEqual(['p-latest']);
    expect(latest.reads).toEqual([true]);
  });

  it('reads every hop of a chain query strongly consistently', async () => {
    const latest = await consistency(
      `/mutual/${USER}/u-latest/${USER}?chainEntityQuery=${PRODUCT}&latest=true`,
    );
    expect(latest.status).toBe(200);
    expect(latest.reads.length).toBeGreaterThan(0);
    expect(latest.reads.every(Boolean)).toBe(true);
  });

  it('reads only `true` as the latest write, as the entity get does', async () => {
    const other = await consistency(
      `/mutual/${USER}/u-latest/${PRODUCT}/p-latest?latest=1`,
    );
    expect(other.reads).toEqual([false]);
  });
});
