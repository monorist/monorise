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
import generalErrorHandler from '../../middlewares/general-error-handler';
import { DependencyContainer } from '../../services/DependencyContainer';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const JOB = 'job' as unknown as EntityType;

const container = new DependencyContainer({
  EntityConfig: {
    job: createEntityConfig({
      name: 'job',
      displayName: 'Job',
      baseSchema: z
        .object({
          status: z.string(),
          status_eq: z.string(),
          'due-date': z.string(),
          where0: z.string(),
          field0: z.string(),
          left: z.number(),
          'left-over': z.number(),
        })
        .partial(),
      mutual: { mutualSchema: z.object({}), mutualFields: {} },
      updateConditions: {
        bothMatch: { status: { $eq: 'open' }, status_eq: 'other' },
        dueLater: { 'due-date': { $gt: '2026' } },
        isOpen: { status: 'open' },
      },
    }),
    stock: createEntityConfig({
      name: 'stock',
      displayName: 'Stock',
      baseSchema: z.object({ 'on-hand': z.number() }).partial(),
      adjustmentConstraints: { 'on-hand': { min: 0 } },
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [JOB, 'stock' as unknown as EntityType],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono()
  .route('/', setupCommonRoutes(container))
  .onError(generalErrorHandler({ nanoid: () => 'e1' } as never));

const send = async (method: string, path: string, body: string) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  });
  return { status: res.status, body: await res.json() };
};

let ids = 0;
const job = async (data: object) => {
  ids += 1;
  await container.entityRepository.createEntity(JOB, data as never, `j${ids}`);
  return `/entity/job/j${ids}`;
};
const patch = (path: string, body: object) =>
  send('PATCH', path, JSON.stringify(body));

beforeAll(async () => {
  await createTestTable(TABLE_NAME, dynamodbClient);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, dynamodbClient);
}, 60000);

describe('a request body Core cannot use', () => {
  const routes = [
    ['POST', '/entity/job'],
    ['PATCH', '/entity/job/j0'],
    ['PUT', '/entity/job/j0'],
    ['POST', '/entity/job/j0/adjust'],
    ['POST', '/mutual/job/j0/job/j1'],
    ['PATCH', '/mutual/job/j0/job/j1'],
    ['POST', '/transaction'],
  ];

  it.each(routes)('%s %s answers 400 to malformed JSON', async (...route) => {
    for (const body of ['{"status":', '']) {
      expect(await send(route[0], route[1], body)).toEqual({
        status: 400,
        body: {
          code: 'API_VALIDATION_ERROR',
          message: 'Request body must be valid JSON',
        },
      });
    }
  });

  it.each(routes)(
    '%s %s answers 400 to JSON that is no object',
    async (...route) => {
      for (const body of ['null', '[]', '"a"']) {
        expect(await send(route[0], route[1], body)).toMatchObject({
          status: 400,
          body: { code: 'API_VALIDATION_ERROR' },
        });
      }
    },
  );
});

describe('field names in an update and its condition', () => {
  it('compares each field with its own value', async () => {
    // `status` with `$eq` and `status_eq` used to share one value.
    const matching = await job({ status: 'open', status_eq: 'other' });
    expect(
      await patch(matching, { left: 1, $condition: 'bothMatch' }),
    ).toMatchObject({ status: 200 });

    const other = await job({ status: 'other', status_eq: 'other' });
    expect(
      await patch(other, { left: 1, $condition: 'bothMatch' }),
    ).toMatchObject({ status: 409 });
  });

  it('takes a name that DynamoDB placeholders cannot carry', async () => {
    const path = await job({ status: 'open', 'due-date': '2027' });
    expect(
      await patch(path, { 'due-date': '2028', $condition: 'dueLater' }),
    ).toMatchObject({ status: 200, body: { data: { 'due-date': '2028' } } });
  });

  it('keeps a field named like a placeholder apart', async () => {
    const path = await job({ status: 'open' });
    const data = { where0: 'w', field0: 'f', status: 'closed' };
    expect(await patch(path, { ...data, $condition: 'isOpen' })).toMatchObject({
      status: 200,
      body: { data },
    });
  });

  it("keeps a caller's own placeholders apart from the update's", async () => {
    await job({ status: 'open', left: 1 });
    const updated = await container.entityRepository.updateEntity(
      JOB,
      `j${ids}`,
      { data: { left: 2 } as never },
      {
        ConditionExpression: '#data.#field0 = :value0',
        ExpressionAttributeNames: { '#data': 'data', '#field0': 'status' },
        ExpressionAttributeValues: { ':value0': { S: 'open' } },
      },
    );
    expect(updated.data).toEqual({ status: 'open', left: 2 });
  });

  it('applies a deprecated constraint to such a field', async () => {
    await container.entityRepository.createEntity(
      'stock' as never,
      { 'on-hand': 2 } as never,
      's1',
    );
    const adjust = () =>
      send('POST', '/entity/stock/s1/adjust', '{"on-hand":-2}');
    expect((await adjust()).status).toBe(200);
    expect((await adjust()).status).toBe(409);
  });
});
