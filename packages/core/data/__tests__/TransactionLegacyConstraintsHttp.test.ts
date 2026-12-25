import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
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

// The deprecated adjustmentConstraints still apply to a standalone adjust. A
// transaction's adjust must apply them too, or the same adjustment that a
// standalone route refuses goes through inside a transaction.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const mockEntityConfig = createMockEntityConfig();
const USER = MockEntityType.USER as unknown as EntityType;

const container = new DependencyContainer({
  EntityConfig: {
    ...mockEntityConfig,
    [USER]: {
      ...mockEntityConfig[MockEntityType.USER],
      baseSchema: mockEntityConfig[MockEntityType.USER].baseSchema.extend({
        maxAge: z.number(),
      }),
      // Static and dynamic: age stays within [0, data.maxAge].
      adjustmentConstraints: {
        age: { min: 0, maxField: 'maxAge' },
        maxAge: { min: 0 },
      },
    },
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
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

const request = async (path: string, body: object) => {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    data: (await res.json()) as Record<string, unknown>,
  };
};

const adjustInTransaction = (entityId: string, age: number) =>
  request('/transaction', {
    operations: [
      {
        operation: 'adjustEntity',
        entityType: USER,
        entityId,
        adjustments: { age },
      },
    ],
  });

const createUser = async (age: number) =>
  (
    await container.entityRepository.createEntity(USER, {
      name: 'legacy',
      username: `legacy-${Date.now()}-${Math.random()}`,
      age,
      maxAge: 30,
    })
  ).entityId as string;

const ageOf = async (entityId: string) =>
  (await container.entityRepository.getEntity(USER, entityId)).data.age;

describe('adjustmentConstraints in a transaction', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('refuses an adjustment below a static min, as a standalone adjust does', async () => {
    const id = await createUser(0);

    const standalone = await request(`/entity/${USER}/${id}/adjust`, {
      age: -5,
    });
    expect(standalone.status).toBe(409);

    const { status } = await adjustInTransaction(id, -5);
    expect(status).toBe(409);
    expect(await ageOf(id)).toBe(0);
  });

  it('refuses an adjustment above a max read from the entity', async () => {
    const id = await createUser(28);

    const { status } = await adjustInTransaction(id, 5);
    expect(status).toBe(409);
    expect(await ageOf(id)).toBe(28);
  });

  it('applies an adjustment within the constraints', async () => {
    const id = await createUser(10);

    const { status } = await adjustInTransaction(id, 20);
    expect(status).toBe(200);
    expect(await ageOf(id)).toBe(30);
  });

  // maxAge has only a min, so raising it puts no condition on it. Its
  // attribute name must not be sent either: DynamoDB refuses a name that no
  // expression uses.
  it('adjusts a field toward no limit alongside a checked one', async () => {
    const id = await createUser(10);

    const standalone = await request(`/entity/${USER}/${id}/adjust`, {
      age: 1,
      maxAge: 1,
    });
    expect(standalone.status).toBe(200);

    const { status } = await request('/transaction', {
      operations: [
        {
          operation: 'adjustEntity',
          entityType: USER,
          entityId: id,
          adjustments: { age: 1, maxAge: 1 },
        },
      ],
    });
    expect(status).toBe(200);
    expect(await ageOf(id)).toBe(12);
  });
});
