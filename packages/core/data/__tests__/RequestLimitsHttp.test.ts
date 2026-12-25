import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import { DependencyContainer } from '../../services/DependencyContainer';

const TYPES = ['author', 'book'];
const container = new DependencyContainer({
  EntityConfig: Object.fromEntries(
    TYPES.map((name) => [
      name,
      createEntityConfig({
        name,
        displayName: name,
        baseSchema: z.object({ name: z.string() }).partial(),
        updateConditions: { any: () => ({}) },
      }),
    ]),
  ) as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: TYPES as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: 'unused',
});
const app = new Hono().route('/', setupCommonRoutes(container));

beforeEach(() => vi.restoreAllMocks());

describe('chain queries', () => {
  // Every author wrote both books with the other.
  const list = () =>
    vi
      .spyOn(container.mutualRepository, 'listEntitiesByEntity')
      .mockImplementation(
        async (byEntityType, byEntityId, entityType) =>
          ({
            items: ['1', '2'].map((entityId) => ({
              byEntityType,
              byEntityId,
              entityType,
              entityId,
            })),
          }) as never,
      );
  const chain = (...types: string[]) =>
    app.request(`/mutual/author/1/book?chainEntityQuery=${types.join(',')}`);

  it('reads each entity of a hop once, however many paths lead to it', async () => {
    const spy = list();
    const res = await chain('book', 'author', 'book', 'author');

    expect(res.status).toBe(200);
    // One read, then two at each of the four hops after it: not 1+2+4+8+16.
    expect(spy).toHaveBeenCalledTimes(9);
    // A book both authors wrote is still listed under each.
    expect((await res.json()).entities).toHaveLength(4);
  });

  it('refuses a chain of more than 10 types, before reading', async () => {
    const spy = list();
    const types = Array.from({ length: 11 }, (_, i) => TYPES[(i + 1) % 2]);

    expect((await chain(...types.slice(1))).status).toBe(200);
    spy.mockClear();
    const res = await chain(...types);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('API_VALIDATION_ERROR');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('transactions', () => {
  const update = (id: number) => ({
    operation: 'updateEntity',
    entityType: 'book',
    entityId: `${id}`,
    payload: { name: 'a' },
    condition: 'any',
  });

  it('refuses more operations than DynamoDB takes, before reading', async () => {
    const read = vi
      .spyOn(container.entityRepository, 'getEntity')
      .mockRejectedValue(new Error('read'));
    const res = await app.request('/transaction', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operations: Array.from({ length: 101 }, (_, i) => update(i)),
      }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('TRANSACTION_ITEM_LIMIT_EXCEEDED');
    expect(read).not.toHaveBeenCalled();
  });
});
