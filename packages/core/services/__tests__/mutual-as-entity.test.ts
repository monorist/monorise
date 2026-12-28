import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Link, defineEntity, defineLink, relation } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { EVENT } from '../../types/event';
import { MutualService } from '../mutual.service';

enum TestEntity {
  STUDENT = 'student',
  COURSE = 'course',
  ENROLLMENT = 'enrollment',
  BADGE = 'badge',
}

// The entities a link can also be stored as.
const enrollmentEntityConfig = defineEntity('enrollment', {
  displayName: 'Enrollment',
  fields: {
    role: z.string(),
    enrolledAt: z.string(),
  },
});

const badgeEntityConfig = defineEntity('badge', {
  displayName: 'Badge',
  fields: {
    role: z.string(),
    enrolledAt: z.string(),
  },
});

// An entity with a relation of its own, required on create: never stored as
// the link's or the entity's data.
const enrollmentWithRequiredBadgesConfig = defineEntity('enrollment', {
  displayName: 'Enrollment',
  fields: {
    role: z.string(),
    enrolledAt: z.string(),
  },
  relations: {
    badgeIds: relation(
      defineLink({
        name: 'enrollment-badge',
        between: ['enrollment', 'badge'],
        data: z.object({}),
      }),
      { required: true },
    ),
  },
});

describe('MutualService.createMutual — asEntity integration', () => {
  const mutualWithoutAsEntity = defineLink({
    name: 'student-course',
    between: ['student', 'course'],
    data: z.object({ role: z.string(), enrolledAt: z.string() }),
  });

  const mutualWithAsEntity = defineLink({
    name: 'student-course',
    between: ['student', 'course'],
    asEntity: 'enrollment',
  });

  const buildEntityConfig = (mutual: Link) =>
    ({
      [TestEntity.STUDENT]: defineEntity('student', {
        displayName: 'Student',
        fields: {
          name: z.string().optional(),
        },
        relations: {
          courseIds: relation(mutual),
        },
      }),
      [TestEntity.COURSE]: defineEntity('course', {
        displayName: 'Course',
        fields: {
          title: z.string().optional(),
        },
      }),
      [TestEntity.ENROLLMENT]: enrollmentEntityConfig,
      [TestEntity.BADGE]: badgeEntityConfig,
    }) as any;

  const buildDeps = () => {
    const entityRepository = {
      getEntity: vi.fn().mockResolvedValue({ data: {} }),
      createEntityTransactItems: vi
        .fn()
        .mockReturnValue([{ Put: { TableName: 'test', Item: {} } }]),
    };
    const mutualRepository = {
      checkMutualExist: vi.fn().mockResolvedValue(undefined),
      createMutualTransactItems: vi.fn().mockReturnValue([]),
    };
    const ddbUtils = {
      executeTransactWrite: vi.fn().mockResolvedValue(undefined),
    };
    const publishEvent = vi.fn().mockResolvedValue(undefined);
    const entityServiceLifeCycle = {
      afterCreateEntityHook: vi.fn().mockResolvedValue(undefined),
    };
    return {
      entityRepository,
      mutualRepository,
      ddbUtils,
      publishEvent,
      entityServiceLifeCycle,
    };
  };

  const createEntityEventCalls = (publishEvent: ReturnType<typeof vi.fn>) =>
    publishEvent.mock.calls.filter(
      ([arg]) => arg.event?.DetailType === EVENT.CORE.CREATE_ENTITY.DetailType,
    );

  it('regression: a mutual config without asEntity never creates a synthetic entity', async () => {
    const EntityConfig = buildEntityConfig(mutualWithoutAsEntity);
    const deps = buildDeps();
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as any,
      deps.mutualRepository as any,
      deps.publishEvent as any,
      deps.ddbUtils as any,
      deps.entityServiceLifeCycle as any,
    );

    await service.createMutual({
      byEntityType: TestEntity.STUDENT as unknown as EntityType,
      byEntityId: 'student-1',
      entityType: TestEntity.COURSE as unknown as EntityType,
      entityId: 'course-1',
      mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
    });

    expect(
      deps.entityRepository.createEntityTransactItems,
    ).not.toHaveBeenCalled();
    expect(
      deps.entityServiceLifeCycle.afterCreateEntityHook,
    ).not.toHaveBeenCalled();
    expect(createEntityEventCalls(deps.publishEvent)).toHaveLength(0);
  });

  it('imperative call-site asEntity (no defineLink for the pair) creates the entity in the same transaction', async () => {
    const EntityConfig = buildEntityConfig(mutualWithoutAsEntity);
    EntityConfig[TestEntity.STUDENT] = defineEntity('student', {
      fields: {},
      relations: { courseIds: relation('course') },
    });
    const deps = buildDeps();
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as any,
      deps.mutualRepository as any,
      deps.publishEvent as any,
      deps.ddbUtils as any,
      deps.entityServiceLifeCycle as any,
    );

    await service.createMutual({
      byEntityType: TestEntity.STUDENT as unknown as EntityType,
      byEntityId: 'student-1',
      entityType: TestEntity.COURSE as unknown as EntityType,
      entityId: 'course-1',
      mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
      options: {
        asEntity: TestEntity.ENROLLMENT as unknown as EntityType,
      },
    });

    expect(
      deps.entityRepository.createEntityTransactItems,
    ).toHaveBeenCalledTimes(1);
    expect(deps.ddbUtils.executeTransactWrite).toHaveBeenCalledTimes(1);
    expect(
      deps.entityServiceLifeCycle.afterCreateEntityHook,
    ).toHaveBeenCalledTimes(1);
    expect(
      deps.entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0][0]
        .entityType,
    ).toBe(TestEntity.ENROLLMENT);
    expect(createEntityEventCalls(deps.publishEvent)).toHaveLength(0);
  });

  it('config-level asEntity (no call-site options) resolves from the link and creates the entity in the same transaction', async () => {
    const EntityConfig = buildEntityConfig(mutualWithAsEntity);
    const deps = buildDeps();
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as any,
      deps.mutualRepository as any,
      deps.publishEvent as any,
      deps.ddbUtils as any,
      deps.entityServiceLifeCycle as any,
    );

    await service.createMutual({
      byEntityType: TestEntity.STUDENT as unknown as EntityType,
      byEntityId: 'student-1',
      entityType: TestEntity.COURSE as unknown as EntityType,
      entityId: 'course-1',
      mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
    });

    expect(
      deps.entityRepository.createEntityTransactItems,
    ).toHaveBeenCalledTimes(1);
    expect(
      deps.entityServiceLifeCycle.afterCreateEntityHook,
    ).toHaveBeenCalledTimes(1);
    expect(
      deps.entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0][0]
        .entityType,
    ).toBe(TestEntity.ENROLLMENT);
    expect(createEntityEventCalls(deps.publishEvent)).toHaveLength(0);
  });

  it('refuses a call-site asEntity other than the one the link is defined with', async () => {
    const EntityConfig = buildEntityConfig(mutualWithAsEntity);
    const deps = buildDeps();
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as any,
      deps.mutualRepository as any,
      deps.publishEvent as any,
      deps.ddbUtils as any,
      deps.entityServiceLifeCycle as any,
    );

    const creating = service.createMutual({
      byEntityType: TestEntity.STUDENT as unknown as EntityType,
      byEntityId: 'student-1',
      entityType: TestEntity.COURSE as unknown as EntityType,
      entityId: 'course-1',
      mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
      options: { asEntity: TestEntity.BADGE as unknown as EntityType },
    });

    await expect(creating).rejects.toThrow("isn't stored as 'badge'");
    expect(deps.ddbUtils.executeTransactWrite).not.toHaveBeenCalled();
  });

  it("storage stays narrowed while afterCreateEntityHook receives the target entity's own mutual-field keys", async () => {
    const mutualWithRequiredFurtherField = defineLink({
      name: 'student-course',
      between: ['student', 'course'],
      asEntity: 'enrollment',
    });

    const EntityConfig = buildEntityConfig(mutualWithRequiredFurtherField);
    EntityConfig[TestEntity.ENROLLMENT] = enrollmentWithRequiredBadgesConfig;
    const deps = buildDeps();
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as any,
      deps.mutualRepository as any,
      deps.publishEvent as any,
      deps.ddbUtils as any,
      deps.entityServiceLifeCycle as any,
    );

    const { mutual } = await service.createMutual({
      byEntityType: TestEntity.STUDENT as unknown as EntityType,
      byEntityId: 'student-1',
      entityType: TestEntity.COURSE as unknown as EntityType,
      entityId: 'course-1',
      mutualPayload: {
        role: 'student',
        enrolledAt: '2026-01-01',
        badgeIds: ['badge-1'],
      },
    });

    // Storage stays narrowed — ENROLLMENT's own relationship ids must not be baked into the
    // mutual's stored data, where they'd go stale the moment those relationships change.
    expect(mutual.mutualData).toEqual({
      role: 'student',
      enrolledAt: '2026-01-01',
    });
    expect(mutual.mutualData).not.toHaveProperty('badgeIds');

    const syntheticEntity =
      deps.entityRepository.createEntityTransactItems.mock.calls[0][0];
    expect(syntheticEntity.data).toEqual({
      role: 'student',
      enrolledAt: '2026-01-01',
    });

    // ...but the hook gets them, to link them.
    const [, hookPayload] =
      deps.entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0];
    expect(hookPayload).toEqual({ badgeIds: ['badge-1'] });
  });

  // The mutual is saved before the hook runs, so a relationship event of the
  // projection that couldn't be sent mustn't take MUTUAL_CREATED with it.
  it('still sends mutual-created when an event of the hook is not sent, and answers as saved', async () => {
    const EntityConfig = buildEntityConfig(mutualWithAsEntity);
    const deps = buildDeps();
    const lost = new StandardError(
      StandardErrorCode.EVENT_NOT_SENT,
      "Event 'entity-mutual-to-create' was not sent: InternalFailure",
    );
    deps.entityServiceLifeCycle.afterCreateEntityHook.mockRejectedValue(lost);
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as never,
      deps.mutualRepository as never,
      deps.publishEvent as never,
      deps.ddbUtils as never,
      deps.entityServiceLifeCycle as never,
    );

    await expect(
      service.createMutual({
        byEntityType: TestEntity.STUDENT as unknown as EntityType,
        byEntityId: 'student-1',
        entityType: TestEntity.COURSE as unknown as EntityType,
        entityId: 'course-1',
        mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
      }),
    ).resolves.toMatchObject({ eventPayload: expect.any(Object) });

    expect(deps.publishEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT.CORE.MUTUAL_CREATED(
          TestEntity.STUDENT as unknown as EntityType,
          TestEntity.COURSE as unknown as EntityType,
        ),
      }),
    );
  });
  it('still sends mutual-created, then throws, when the hook fails for another reason', async () => {
    const EntityConfig = buildEntityConfig(mutualWithAsEntity);
    const deps = buildDeps();
    const broken = new Error('hook failed');
    deps.entityServiceLifeCycle.afterCreateEntityHook.mockRejectedValue(broken);
    const service = new MutualService(
      EntityConfig,
      deps.entityRepository as never,
      deps.mutualRepository as never,
      deps.publishEvent as never,
      deps.ddbUtils as never,
      deps.entityServiceLifeCycle as never,
    );

    await expect(
      service.createMutual({
        byEntityType: TestEntity.STUDENT as unknown as EntityType,
        byEntityId: 'student-1',
        entityType: TestEntity.COURSE as unknown as EntityType,
        entityId: 'course-1',
        mutualPayload: { role: 'student', enrolledAt: '2026-01-01' },
      }),
    ).rejects.toBe(broken);

    expect(deps.publishEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT.CORE.MUTUAL_CREATED(
          TestEntity.STUDENT as unknown as EntityType,
          TestEntity.COURSE as unknown as EntityType,
        ),
      }),
    );
  });
});
