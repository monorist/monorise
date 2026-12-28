import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../../base';
import type { Entity as EntityType } from '../../../../base';
import {
  StandardError,
  StandardErrorCode,
} from '../../../errors/standard-error';
import { UpsertEntityController } from '../upsert-entity.controller';

enum TestEntity {
  PROJECT = 'project',
  ORGANISATION = 'organisation',
}

// Built via the real createEntityConfig factory (not a hand-rolled mock) so
// this also exercises the factory→call-site wiring, matching
// create-mutual-schema.test.ts's own pattern.
const projectConfig = createEntityConfig({
  name: TestEntity.PROJECT,
  displayName: 'Project',
  baseSchema: z.object({ name: z.string() }).partial(),
  createSchema: z.object({ name: z.string() }),
  mutual: {
    mutualSchema: z.object({ organisationIds: z.string().array() }).partial(),
    createMutualSchema: z.object({ organisationIds: z.string().array() }),
    mutualFields: {
      organisationIds: { entityType: TestEntity.ORGANISATION as unknown as EntityType },
    },
  },
});

const EntityConfig: any = {
  [TestEntity.PROJECT]: projectConfig,
};

// Minimal duck-typed Hono context — createMiddleware's wrapped callback only
// ever touches req.header/req.param/req.json and c.status/c.json at runtime,
// so a hand-built object covering exactly that surface exercises the real
// controller code without needing a live Hono app + LocalStack table (the
// pattern data/__tests__/*Http.test.ts uses for full-stack HTTP coverage —
// out of scope for this focused regression test).
function fakeContext(entityId: string, body: object) {
  let statusCode = 200;
  return {
    req: {
      header: () => undefined,
      param: () => ({ entityType: TestEntity.PROJECT, entityId }),
      json: async () => body,
    },
    status: (code: number) => {
      statusCode = code;
    },
    json: (data: unknown) => ({ status: statusCode, data }),
  } as any;
}

describe('UpsertEntityController — conditions', () => {
  it.each([
    ['$condition', 'publish'],
    ['$where', { name: { $eq: 'x' } }],
  ])('refuses %s, rather than writing without it', async (key, value) => {
    const entityRepository = { getEntity: vi.fn(), upsertEntity: vi.fn() };
    const publishEvent = vi.fn();
    const { controller } = new UpsertEntityController(
      EntityConfig,
      entityRepository as any,
      publishEvent,
    );

    const result = await controller(
      fakeContext('project-1', {
        name: 'New Website',
        organisationIds: [],
        [key]: value,
      }),
      async () => {},
    );

    expect(result).toMatchObject({
      status: 400,
      data: {
        code: 'API_VALIDATION_ERROR',
        message: expect.stringContaining(key),
      },
    });
    expect(entityRepository.getEntity).not.toHaveBeenCalled();
    expect(entityRepository.upsertEntity).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });
});

describe('UpsertEntityController — createMutualSchema on the insert case', () => {
  const buildController = (entityRepository: any) =>
    new UpsertEntityController(
      EntityConfig,
      entityRepository,
      vi.fn().mockResolvedValue(undefined),
    );

  it('rejects an insert (entity does not yet exist) missing a field required by createMutualSchema', async () => {
    const entityRepository = {
      getEntity: vi
        .fn()
        .mockRejectedValue(
          new StandardError(
            StandardErrorCode.ENTITY_IS_UNDEFINED,
            'Entity item empty',
          ),
        ),
      upsertEntity: vi.fn(),
    };
    const controller = buildController(entityRepository);

    const result = await controller.controller(
      fakeContext('project-1', { name: 'New Website' }), // no organisationIds
      async () => {},
    );

    expect(entityRepository.upsertEntity).not.toHaveBeenCalled();
    expect((result as any).status).toBe(400);
    expect((result as any).data.code).toBe('API_VALIDATION_ERROR');
  });

  it('accepts an insert that satisfies createMutualSchema and wires the mutual', async () => {
    const entityRepository = {
      getEntity: vi
        .fn()
        .mockRejectedValue(
          new StandardError(
            StandardErrorCode.ENTITY_IS_UNDEFINED,
            'Entity item empty',
          ),
        ),
      upsertEntity: vi.fn().mockResolvedValue({
        entityId: 'project-1',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    };
    const controller = buildController(entityRepository);

    const result = await controller.controller(
      fakeContext('project-1', {
        name: 'New Website',
        organisationIds: ['org-1'],
      }),
      async () => {},
    );

    expect(entityRepository.upsertEntity).toHaveBeenCalled();
    expect((result as any).status).toBe(200);
  });

  it('does NOT require the createMutualSchema field when the entity already exists (this is an update, not an insert)', async () => {
    const entityRepository = {
      getEntity: vi.fn().mockResolvedValue({ entityId: 'project-1' }),
      upsertEntity: vi.fn().mockResolvedValue({
        entityId: 'project-1',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    };
    const controller = buildController(entityRepository);

    // No organisationIds — must succeed, matching mutualSchema's own
    // (partial) leniency for updates, same as every other update path.
    const result = await controller.controller(
      fakeContext('project-1', { name: 'New Website renamed' }),
      async () => {},
    );

    expect(entityRepository.upsertEntity).toHaveBeenCalled();
    expect((result as any).status).toBe(200);
  });

  it('rethrows an unexpected getEntity error rather than misclassifying it as an insert', async () => {
    const entityRepository = {
      getEntity: vi
        .fn()
        .mockRejectedValue(new Error('DynamoDB is unavailable')),
      upsertEntity: vi.fn(),
    };
    const controller = buildController(entityRepository);

    await expect(
      controller.controller(
        fakeContext('project-1', { name: 'New Website' }),
        async () => {},
      ),
    ).rejects.toThrow('DynamoDB is unavailable');

    expect(entityRepository.upsertEntity).not.toHaveBeenCalled();
  });
});

describe('UpsertEntityController — errors', () => {
  const buildController = (entityRepository: any) =>
    new UpsertEntityController(
      EntityConfig,
      entityRepository,
      vi.fn().mockResolvedValue(undefined),
    );

  it('answers 409 when the upsert clashes on a unique value', async () => {
    const entityRepository = {
      getEntity: vi.fn().mockResolvedValue({ entityId: 'project-1' }),
      upsertEntity: vi
        .fn()
        .mockRejectedValue(
          new StandardError(
            StandardErrorCode.UNIQUE_VALUE_EXISTS,
            "name 'New Website' already exists",
          ),
        ),
    };
    const controller = buildController(entityRepository);

    const result = await controller.controller(
      fakeContext('project-1', { name: 'New Website' }),
      async () => {},
    );

    expect((result as any).status).toBe(409);
    expect((result as any).data).toEqual({
      code: StandardErrorCode.UNIQUE_VALUE_EXISTS,
      message: "name 'New Website' already exists",
    });
  });
});

describe('UpsertEntityController — a config built by hand', () => {
  it('upserts a type whose baseSchema has no shape, as before', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = createEntityConfig({
      name: TestEntity.PROJECT,
      displayName: 'Project',
      // Not a ZodObject: no .shape and no .partial().
      baseSchema: z
        .object({ name: z.string() })
        .partial()
        .refine(() => true) as never,
      createSchema: z.object({ name: z.string() }),
    });
    const entityRepository = {
      getEntity: vi.fn(),
      upsertEntity: vi.fn().mockResolvedValue({
        entityId: 'project-1',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    };
    const { controller } = new UpsertEntityController(
      { [TestEntity.PROJECT]: config } as never,
      entityRepository as never,
      vi.fn().mockResolvedValue(undefined),
    );

    const result = await controller(
      fakeContext('project-1', { name: 'New Website' }),
      async () => {},
    );

    expect(result).toMatchObject({ status: 200 });
    expect(entityRepository.upsertEntity).toHaveBeenCalledWith(
      TestEntity.PROJECT,
      'project-1',
      { name: 'New Website' },
    );
    warn.mockRestore();
  });
});
