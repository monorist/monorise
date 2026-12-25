import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const SEAT = 'seat' as unknown as EntityType;
const OPEN = 'open' as unknown as EntityType;

const container = new DependencyContainer({
  EntityConfig: {
    seat: createEntityConfig({
      name: 'seat',
      displayName: 'Seat',
      baseSchema: z
        .object({
          name: z.string(),
          taken: z.number().int().min(0).max(10),
          rating: z.number().positive().nullable().default(1),
          price: z.number().min(0.1),
          either: z.union([z.string(), z.number()]),
          free: z.number(),
        })
        .partial(),
      adjustmentConditions: undefined,
    }),
    open: createEntityConfig({
      name: 'open',
      displayName: 'Open',
      baseSchema: z.object({ name: z.string() }).partial().passthrough(),
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [SEAT, OPEN],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono().route('/', setupCommonRoutes(container));

const post = async (path: string, body: object) => {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const create = async (type: EntityType, data: object) =>
  (await container.entityRepository.createEntity(type, data as never))
    .entityId as string;
const read = async (type: EntityType, id: string) =>
  (await container.entityRepository.getEntity(type, id)).data as Record<
    string,
    unknown
  >;

const ways = {
  standalone: (type: EntityType, id: string, adjustments: object) =>
    post(`/entity/${type}/${id}/adjust`, adjustments),
  'in a transaction': (type: EntityType, id: string, adjustments: object) =>
    post('/transaction', {
      operations: [
        {
          operation: 'adjustEntity',
          entityType: type,
          entityId: id,
          adjustments,
        },
      ],
    }),
};

beforeAll(async () => {
  await createTestTable(TABLE_NAME, dynamodbClient);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, dynamodbClient);
}, 60000);

describe.each(Object.entries(ways))('adjust, %s', (_way, adjust) => {
  it.each([
    ['a field the schema does not declare', { isAdmin: 1 }],
    ['a field that is not a number', { name: 1 }],
    ['a fraction of a whole number', { taken: 0.5 }],
    ['one bad field among good ones', { free: 1, isAdmin: 1 }],
  ])('refuses %s', async (_what, adjustments) => {
    const id = await create(SEAT, { name: 'a', taken: 5 });
    const res = await adjust(SEAT, id, adjustments);

    expect(res).toMatchObject({
      status: 400,
      body: { code: 'INVALID_ADJUSTMENT' },
    });
    expect(await read(SEAT, id)).toEqual({ name: 'a', taken: 5 });
  });

  it.each([
    ['past its max', { taken: 9 }, { taken: 2 }],
    ['past its min', { taken: 1 }, { taken: -2 }],
    ['below 0 when the field is missing', {}, { taken: -1 }],
    ['past its max when the field is missing', {}, { taken: 11 }],
    ['to an exclusive limit', { rating: 1 }, { rating: -1 }],
  ])('refuses to take a field %s', async (_what, data, adjustments) => {
    const id = await create(SEAT, data);

    expect((await adjust(SEAT, id, adjustments)).status).toBe(409);
    expect(await read(SEAT, id)).toEqual(data);
  });

  it.each([
    ['up to its max', { taken: 9 }, { taken: 1 }, { taken: 10 }],
    ['down to its min', { taken: 1 }, { taken: -1 }, { taken: 0 }],
    ['that is missing', {}, { taken: 10 }, { taken: 10 }],
    ['back towards its limit', { taken: 20 }, { taken: -5 }, { taken: 15 }],
    ['to a fractional min', { price: 0.3 }, { price: -0.2 }, { price: 0.1 }],
    ['with no limits', { free: 1 }, { free: -5.5 }, { free: -4.5 }],
    ['that may hold a number', { either: 1 }, { either: 1 }, { either: 2 }],
  ])('adjusts a field %s', async (_what, data, adjustments, after) => {
    const id = await create(SEAT, data);

    expect((await adjust(SEAT, id, adjustments)).status).toBe(200);
    expect(await read(SEAT, id)).toEqual(after);
  });

  it('takes an undeclared field when the schema passes them through', async () => {
    const id = await create(OPEN, { visits: 1 });

    expect((await adjust(OPEN, id, { visits: 1 })).status).toBe(200);
    expect(await read(OPEN, id)).toEqual({ visits: 2 });
  });

  it('does not create an entity that does not exist', async () => {
    expect(
      (await adjust(SEAT, 'missing', { taken: 1 })).status,
    ).toBeGreaterThan(399);
    await expect(read(SEAT, 'missing')).rejects.toThrow();
  });
});

it('keeps the limit under concurrent adjustments', async () => {
  const id = await create(SEAT, { taken: 8 });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => ways.standalone(SEAT, id, { taken: 1 })),
  );

  expect(results.filter(({ status }) => status === 200)).toHaveLength(2);
  expect(await read(SEAT, id)).toEqual({ taken: 10 });
});
