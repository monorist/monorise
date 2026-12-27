import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { z as z3 } from 'zod';
import { z as z4 } from 'zod/v4';
import * as mini from 'zod/v4-mini';
import * as core from 'zod/v4/core';
import { createEntityConfig } from '../../../base';
import { flattenZodError } from '../../errors/zod-error';
import { TransactionService } from '../../services/transaction.service';
import { AdjustEntityController } from '../entity/adjust-entity.controller';
import { CreateEntityController } from '../entity/create-entity.controller';
import { UpdateEntityController } from '../entity/update-entity.controller';
import { UpsertEntityController } from '../entity/upsert-entity.controller';
import { CreateMutualController } from '../mutual/create-mutual.controller';
import { UpdateMutualController } from '../mutual/update-mutual.controller';
import { ExecuteTransactionController } from '../transaction/execute-transaction.controller';

// An app's own code can validate with any version of zod while a request runs,
// and what it throws is still the client's bad input.
const refusedBy = {
  'zod 3': z3.object({ age: z3.number() }).safeParse({ age: 'x' }).error,
  'zod 4': z4.object({ age: z4.number() }).safeParse({ age: 'x' }).error,
  'zod/v4-mini': mini.safeParse(mini.object({ age: mini.number() }), {
    age: 'x',
  }).error,
  'zod/v4/core': core.safeParse(mini.object({ age: mini.number() }), {
    age: 'x',
  }).error,
};

const config = {
  item: createEntityConfig({
    name: 'item',
    displayName: 'Item',
    baseSchema: z3.object({ age: z3.number() }).partial(),
    mutual: { mutualSchema: z3.object({}), mutualFields: {} },
  } as never),
} as never;

// Each route, with what it calls failing with `error`.
const routes = {
  'create entity': (error: unknown) =>
    new CreateEntityController({
      createEntity: vi.fn().mockRejectedValue(error),
    } as never),
  'update entity': (error: unknown) =>
    new UpdateEntityController({
      updateEntity: vi.fn().mockRejectedValue(error),
    } as never),
  'adjust entity': (error: unknown) =>
    new AdjustEntityController({
      adjustEntity: vi.fn().mockRejectedValue(error),
    } as never),
  'upsert entity': (error: unknown) =>
    new UpsertEntityController(
      config,
      { upsertEntity: vi.fn().mockRejectedValue(error) } as never,
      vi.fn(),
    ),
  'create mutual': (error: unknown) =>
    new CreateMutualController({
      createMutual: vi.fn().mockRejectedValue(error),
    } as never),
  'update mutual': (error: unknown) =>
    new UpdateMutualController({
      updateMutual: vi.fn().mockRejectedValue(error),
    } as never),
  transaction: (error: unknown) =>
    new ExecuteTransactionController({
      executeTransaction: vi.fn().mockRejectedValue(error),
    } as never),
};

describe.each(Object.entries(routes))('%s', (route, build) => {
  it.each(Object.entries(refusedBy))(
    'answers 400 with the fields a %s error refused',
    async (_name, error) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const app = new Hono();
      app.onError((_err, c) => c.json({ code: 'UNHANDLED' }, 500));
      app.post('/:entityType/:entityId', build(error).controller);

      const res = await app.request('/item/i1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          route === 'adjust entity' ? { age: 1 } : { operations: [{}] },
        ),
      });
      vi.restoreAllMocks();

      expect(await res.json()).toMatchObject({
        code: 'API_VALIDATION_ERROR',
        details: {
          formErrors: [],
          fieldErrors: { age: [expect.any(String)] },
        },
      });
      expect(res.status).toBe(400);
    },
  );
});

it('answers a zod 3 error as its own flatten() does', () => {
  const { error } = z3
    .object({ a: z3.number(), b: z3.object({ c: z3.string() }) })
    .strict()
    .refine(() => false, 'whole')
    .safeParse({ a: 'x', b: { c: 1 }, d: 1 });
  expect(flattenZodError(error as z3.ZodError)).toEqual(error?.flatten());
});

it('stays quick however many issues a field has', () => {
  const issues = Array.from({ length: 100_000 }, (_, i) => ({
    path: ['ids', i],
    message: 'Expected string',
  }));
  const started = Date.now();
  const { fieldErrors } = flattenZodError({ issues });
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(fieldErrors.ids).toHaveLength(100_000);
});

it('takes a refused field of any name', () => {
  const { error } = z3
    .record(z3.number())
    .safeParse(JSON.parse('{"constructor":"x","__proto__":"x"}'));
  const { fieldErrors } = flattenZodError(error as z3.ZodError);
  expect(Object.keys(fieldErrors)).toContain('constructor');
});

it("names a transaction's operation in any zod error", async () => {
  const error = refusedBy['zod/v4-mini'];
  const service = new TransactionService(
    config,
    [],
    {} as never,
    {} as never,
    vi.fn(),
    {} as never,
    {} as never,
    { prepareCreateMutual: vi.fn().mockRejectedValue(error) } as never,
  );
  await expect(
    service.executeTransaction([
      {
        operation: 'createMutual',
        byEntityType: 'item',
        byEntityId: 'i1',
        entityType: 'item',
        entityId: 'i2',
      },
    ] as never),
  ).rejects.toMatchObject({ operationIndex: 0 });
});
