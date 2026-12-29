import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, defineEntity } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import type { EntityConfigs } from '../../helpers/entity-config';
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
    seat: defineEntity('seat', {
      displayName: 'Seat',
      fields: {
        name: z.string().optional(),
        taken: z.number().int().min(0).max(10).optional(),
        rating: z.number().positive().nullable().default(1),
        price: z.number().min(0.1).optional(),
        either: z.union([z.string(), z.number()]).optional(),
        free: z.number().optional(),
        limit_data: z.number().min(0).optional(),
        limit_0_0: z.number().min(0).optional(),
        huge: z.number().min(-1e200).max(1e16).optional(),
        endless: z.number().max(Number.MAX_VALUE).optional(),
        fine: z.number().min(0).max(1).optional(),
        orNull: z.number().min(0).or(z.null()).optional(),
        ranges: z
          .union([z.number().max(10), z.number().int().max(20), z.string()])
          .optional(),
        bands: z
          .union([z.number().min(0).max(10), z.number().min(100).max(200)])
          .optional(),
        steps: z
          .union([z.literal(0), z.literal(10), z.literal('x')])
          .optional(),
        // As many as DynamoDB takes in several lists of values.
        levels: z
          .union(
            Array.from({ length: 150 }, (_, at) => z.literal(at * 2)) as never,
          )
          .optional(),
        tooMany: z
          .union(Array.from({ length: 900 }, (_, at) => z.literal(at)) as never)
          .optional(),
        zero: z.number().min(0).optional(),
        stampType: z.number().optional(),
        limit_updatedAt: z.number().optional(),
        word: z.literal('x').optional(),
        one: z.literal(1).optional(),
      },
      adjustmentConditions: undefined,
    }),
    open: defineEntity('open', {
      displayName: 'Open',
      fields: {
        name: z.string().optional(),
      },
    }),
  } as unknown as EntityConfigs,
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
  (await container.entityRepository.getEntity(type, id, { raw: true }))
    .data as Record<string, unknown>;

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
    ['a word', { word: 1 }],
    ['a field with too many values to check', { tooMany: 1 }],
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
    ['past a limit beyond safe integers', { huge: 5e15 }, { huge: 6e15 }],
    [
      'past its min by less than a float can tell',
      { fine: 0.123456789012345 },
      { fine: -0.1234567890123451 },
    ],
    ['past the limit of a union', { orNull: 0 }, { orNull: -1 }],
    ['past every range of a union', { ranges: 10 }, { ranges: 11 }],
    ['past the range that takes fractions', { ranges: 10 }, { ranges: 0.5 }],
    ['off its only value', { one: 1 }, { one: 1 }],
    ['towards its only value, but not to it', { one: 5 }, { one: -1 }],
    ['between the ranges of a union', { bands: 5 }, { bands: 50 }],
    ['below every range of a union', { bands: 5 }, { bands: -6 }],
    ['between the values of a union', { steps: 0 }, { steps: 5 }],
    ['between ranges when missing', {}, { bands: 50 }],
    ['off a long list of values', { levels: 0 }, { levels: 201 }],
  ])('refuses to take a field %s', async (_what, data, adjustments) => {
    const id = await create(SEAT, data);

    expect((await adjust(SEAT, id, adjustments)).status).toBe(409);
    expect(await read(SEAT, id)).toEqual(data);
  });

  it.each([
    ['up to its max', { taken: 9 }, { taken: 1 }, { taken: 10 }],
    ['down to its min', { taken: 1 }, { taken: -1 }, { taken: 0 }],
    ['that is missing', {}, { taken: 10 }, { taken: 10 }],
    // From the default a read shows, not 0.
    ['that is missing but has a default', {}, { rating: 2 }, { rating: 3 }],
    ['down from its default', {}, { rating: -0.5 }, { rating: 0.5 }],
    ['back towards its limit', { taken: 20 }, { taken: -5 }, { taken: 15 }],
    ['to a fractional min', { price: 0.3 }, { price: -0.2 }, { price: 0.1 }],
    [
      'exactly to its limit',
      { fine: 0.1234567890123451 },
      { fine: -0.1234567890123451 },
      { fine: 0 },
    ],
    ['far from a huge limit', { huge: 1 }, { huge: 1 }, { huge: 2 }],
    [
      'with a limit no value reaches',
      { endless: 1 },
      { endless: 1 },
      { endless: 2 },
    ],
    [
      'from one range of a union to another',
      { bands: 5 },
      { bands: 95 },
      { bands: 100 },
    ],
    [
      'from one value of a union to another',
      { steps: 0 },
      { steps: 10 },
      { steps: 10 },
    ],
    [
      'along a long list of values',
      { levels: 0 },
      { levels: 298 },
      { levels: 298 },
    ],
    [
      "that shares a name with the update's own values",
      { zero: 1, stampType: 1, limit_updatedAt: 1 },
      { zero: 5, stampType: 2, limit_updatedAt: 3 },
      { zero: 6, stampType: 3, limit_updatedAt: 4 },
    ],
    ['of a union, when missing', {}, { ranges: 5 }, { ranges: 5 }],
    ['by a tiny step', { fine: 0 }, { fine: 1e-30 }, { fine: 1e-30 }],
    [
      'within one range of a union',
      { ranges: 10 },
      { ranges: 5 },
      { ranges: 15 },
    ],
    [
      'whose name resembles a placeholder',
      { limit_data: 5, limit_0_0: 5, taken: 5 },
      { taken: -1, limit_data: -2, limit_0_0: -3 },
      { limit_data: 3, limit_0_0: 2, taken: 4 },
    ],
    ['with no limits', { free: 1 }, { free: -5.5 }, { free: -4.5 }],
    ['that may hold a number', { either: 1 }, { either: 1 }, { either: 2 }],
  ])('adjusts a field %s', async (_what, data, adjustments, after) => {
    const id = await create(SEAT, data);

    expect((await adjust(SEAT, id, adjustments)).status).toBe(200);
    expect(await read(SEAT, id)).toEqual(after);
  });

  it('refuses a field the entity does not declare', async () => {
    const id = await create(OPEN, { name: 'a' });

    expect((await adjust(OPEN, id, { visits: 1 })).status).toBe(400);
    expect(await read(OPEN, id)).toEqual({ name: 'a' });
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
