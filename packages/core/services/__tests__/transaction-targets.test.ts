import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import type { TransactionOperation } from '../../types/transaction';
import { TransactionService } from '../transaction.service';

const EntityConfig = {
  order: createEntityConfig({
    name: 'order',
    displayName: 'Order',
    baseSchema: z.object({ status: z.string() }).partial(),
  }),
} as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>;

const run = async (operation: Record<string, unknown>) => {
  const transactWriteItems = vi.fn(async () => ({}));
  const service = new TransactionService(
    EntityConfig,
    [],
    {} as never, // entityRepository
    { transactWriteItems } as never,
    vi.fn() as never,
    {} as never, // entityServiceLifeCycle
    {} as never, // eventUtils
    {} as never, // mutualService
  );
  const error = await service
    .executeTransaction([operation as unknown as TransactionOperation])
    .catch((err) => err);
  expect(transactWriteItems).not.toHaveBeenCalled();
  return error;
};

describe("TransactionService: an operation's types and IDs", () => {
  it.each([
    [{ operation: 'createEntity', payload: {} }],
    [{ operation: 'updateEntity', payload: { status: 'paid' } }],
    [{ operation: 'adjustEntity', adjustments: { total: 1 } }],
    [{ operation: 'deleteEntity' }],
  ])('refuses an ID or type that is not a string: %o', async (operation) => {
    for (const entityId of [['o1'], { id: 'o1' }, 5]) {
      expect(
        await run({ ...operation, entityType: 'order', entityId }),
      ).toMatchObject({ code: 'TRANSACTION_INVALID_OPERATION' });
    }
    expect(
      await run({ ...operation, entityType: ['order'], entityId: 'o1' }),
    ).toMatchObject({ code: 'INVALID_ENTITY_TYPE' });
  });

  it('refuses a relationship type that is not a string', async () => {
    const operation = {
      operation: 'createMutual',
      byEntityType: 'order',
      byEntityId: 'o1',
      entityType: 'order',
      entityId: 'o2',
    };
    for (const field of ['byEntityType', 'entityType']) {
      expect(await run({ ...operation, [field]: ['order'] })).toMatchObject({
        code: 'INVALID_ENTITY_TYPE',
      });
    }
  });

  it('needs an ID for everything but a create', async () => {
    expect(
      await run({ operation: 'deleteEntity', entityType: 'order' }),
    ).toMatchObject({ code: 'TRANSACTION_INVALID_OPERATION' });
  });
});
