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

// Every listing reads `limit` the same way: a whole number of zero or more,
// where 0, like none, returns every item. Anything else is a 400, not a NaN
// passed on to DynamoDB.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();

const container = new DependencyContainer({
  EntityConfig: {
    item: createEntityConfig({
      name: 'item',
      displayName: 'Item',
      baseSchema: z.object({ name: z.string() }).partial(),
      tags: [{ name: 'grouped', processor: () => [{ group: 'g' }] }],
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: ['item'] as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const listings = {
  entity: (limit: string) => `/entity/item?limit=${limit}`,
  tag: (limit: string) => `/tag/item/grouped?group=g&limit=${limit}`,
  relationship: (limit: string) => `/mutual/item/i1/item?limit=${limit}`,
};

describe('limit on every listing', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  for (const [name, url] of Object.entries(listings)) {
    it(`${name}: refuses a limit that isn't a whole number of zero or more`, async () => {
      for (const limit of [
        'abc',
        '-1',
        '1.5',
        '1e2',
        '2147483648',
        '99999999999999999999',
      ]) {
        const res = await app.request(url(limit));
        expect([limit, res.status]).toEqual([limit, 400]);
      }
    });

    it(`${name}: takes 0, an empty limit and a positive whole number`, async () => {
      for (const limit of ['0', '', '2']) {
        const res = await app.request(url(limit));
        expect([limit, res.status]).toEqual([limit, 200]);
      }
    });
  }
});
