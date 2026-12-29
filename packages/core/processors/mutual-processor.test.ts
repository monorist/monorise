import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { SQSEvent } from 'aws-lambda';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type AnyEntity,
  type MutualDefinition,
  defineEntity,
  defineMutual,
  mutual,
} from '../../base';
import type { Entity as EntityType } from '../../base';
import { DbUtils } from '../data/DbUtils';
import { MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../helpers/test/test-utils';
import type { DependencyContainer } from '../services/DependencyContainer';
import { EVENT } from '../types/event';
import { type EventDetailBody, handler } from './mutual-processor';

enum TestEntity {
  STUDENT = 'student',
  COURSE = 'course',
  ENROLLMENT = 'enrollment',
  BADGE = 'badge',
}

const enrollmentEntityConfig = defineEntity('enrollment', {
  displayName: 'Enrollment',
  fields: {
    role: z.string(),
  },
});

const mutualWithoutAsEntity = defineMutual({
  name: 'student-course',
  between: ['student', 'course'],
  data: z.object({ role: z.string() }),
});

const mutualWithAsEntity = defineMutual({
  name: 'student-course',
  between: ['student', 'course'],
  asEntity: 'enrollment',
});

// An enrollment has a mutual field of its own, to badges. A new mutual's data can
// name them, but they're never stored as the mutual's or the enrollment's data.
const enrollmentBadgeMutual = defineMutual({
  name: 'enrollment-badge',
  between: ['enrollment', 'badge'],
  data: z.object({}),
});

const enrollmentWithBadgesConfig = defineEntity('enrollment', {
  displayName: 'Enrollment',
  fields: {
    role: z.string(),
  },
  mutuals: {
    badgeIds: mutual(enrollmentBadgeMutual),
  },
});

const mutualWithAsEntityAndFurtherMutualFields = defineMutual({
  name: 'student-course',
  between: ['student', 'course'],
  asEntity: 'enrollment',
});

// The same with the mutual field required: every new mutual has to name its badges.
const enrollmentWithRequiredBadgesConfig = defineEntity('enrollment', {
  displayName: 'Enrollment',
  fields: {
    role: z.string(),
  },
  mutuals: {
    badgeIds: mutual(enrollmentBadgeMutual, { required: true }),
  },
});

const mutualWithAsEntityAndRequiredMutualField = defineMutual({
  name: 'student-course',
  between: ['student', 'course'],
  asEntity: 'enrollment',
});

type LinkData = {
  id: string;
  ids: string[];
  current?: Record<string, unknown>;
  sent?: Record<string, unknown>;
  context?: Record<string, unknown>;
};

function buildContainer(
  link: MutualDefinition,
  opts: {
    data?: (link: LinkData) => Record<string, unknown>;
    // The mutual field has no `data` at all.
    noData?: boolean;
    // The course has a mutual field for the same mutual, so either side can change
    // the mutuals.
    bothSides?: boolean;
    getEntity?: ReturnType<typeof vi.fn>;
    listEntitiesByEntity?: ReturnType<typeof vi.fn>;
    asEntityConfig?: AnyEntity;
  } = {},
) {
  const EntityConfig = {
    [TestEntity.STUDENT]: defineEntity('student', {
      displayName: 'Student',
      fields: {
        name: z.string().optional(),
      },
      mutuals: {
        // Without `data`, a new mutual has none, which would fail every mutual
        // here that requires `role`.
        courseIds: mutual(
          link,
          opts.noData
            ? {}
            : { data: opts.data ?? (() => ({ role: 'student' })) },
        ),
      },
    }),
    [TestEntity.COURSE]: defineEntity('course', {
      displayName: 'Course',
      fields: { title: z.string().optional() },
      mutuals: opts.bothSides
        ? {
            studentIds: mutual(
              link,
              opts.noData ? {} : { data: () => ({ role: 'student' }) },
            ),
          }
        : {},
    }),
    [TestEntity.ENROLLMENT]: opts.asEntityConfig ?? enrollmentEntityConfig,
    [TestEntity.BADGE]: defineEntity('badge', {
      displayName: 'Badge',
      fields: {
        label: z.string().optional(),
      },
    }),
  } as any;

  const entityRepository = {
    getEntity: opts.getEntity ?? vi.fn().mockResolvedValue({ data: {} }),
    createEntityTransactItems: vi
      .fn()
      .mockReturnValue([
        { Put: { TableName: 'test', Item: { tag: 'entity-1' } } },
        { Put: { TableName: 'test', Item: { tag: 'entity-2' } } },
      ]),
  };
  const mutualRepository = {
    createMutualLock: vi.fn().mockResolvedValue(undefined),
    deleteMutualLock: vi.fn().mockResolvedValue(undefined),
    expireMutualLock: vi.fn().mockResolvedValue(undefined),
    listEntitiesByEntity:
      opts.listEntitiesByEntity ?? vi.fn().mockResolvedValue({ items: [] }),
    createMutualTransactItems: vi
      .fn()
      .mockReturnValue([
        { Put: { TableName: 'test', Item: { tag: 'mutual-1' } } },
        { Put: { TableName: 'test', Item: { tag: 'mutual-2' } } },
        { Put: { TableName: 'test', Item: { tag: 'mutual-3' } } },
      ]),
    // The link it wrote, as the repository returns it.
    createMutual: vi.fn(
      async (
        byEntityType,
        byEntityId,
        byData,
        entityType,
        entityId,
        data,
        mutualData,
        opts,
      ) => ({
        byEntityType,
        byEntityId,
        byData,
        entityType,
        entityId,
        data,
        mutualData,
        createdAt: opts?.createAndUpdateDatetime?.toISOString(),
        byEntityCreatedAt: opts?.byEntityCreatedAt,
        entityCreatedAt: opts?.entityCreatedAt,
      }),
    ),
    refreshCopy: vi.fn().mockResolvedValue(undefined),
    restampLink: vi.fn().mockResolvedValue(undefined),
    removeLink: vi.fn().mockResolvedValue(undefined),
    updateMutual: vi.fn().mockResolvedValue(undefined),
  };
  const dynamodbClient = {
    transactWriteItems: vi.fn().mockResolvedValue(undefined),
  };
  const entityServiceLifeCycle = {
    afterCreateEntityHook: vi.fn().mockResolvedValue(undefined),
  };
  const publishEvent = vi.fn().mockResolvedValue(undefined);

  const container = {
    config: { EntityConfig },
    entityRepository,
    mutualRepository,
    publishEvent,
    dynamodbClient,
    entityServiceLifeCycle,
  } as unknown as DependencyContainer;

  return {
    container,
    entityRepository,
    mutualRepository,
    dynamodbClient,
    entityServiceLifeCycle,
    publishEvent,
  };
}

function buildEvent(overrides: Partial<EventDetailBody> = {}): SQSEvent {
  const detail: EventDetailBody = {
    mutualIds: ['course-1'],
    byEntityType: TestEntity.STUDENT as unknown as EntityType,
    byEntityId: 'student-1',
    entityType: TestEntity.COURSE as unknown as EntityType,
    field: 'courseIds',
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };

  return {
    Records: [
      {
        messageId: 'msg-1',
        body: JSON.stringify({
          source: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE.Source,
          'detail-type': EVENT.CORE.ENTITY_MUTUAL_TO_CREATE.DetailType,
          detail,
        }),
      },
    ],
  } as unknown as SQSEvent;
}

const createEntityEventCalls = (publishEvent: ReturnType<typeof vi.fn>) =>
  publishEvent.mock.calls.filter(
    ([arg]) => arg.event?.DetailType === EVENT.CORE.CREATE_ENTITY.DetailType,
  );

describe('mutual-processor handler — asEntity (mutuals of a mutual field)', () => {
  it('creates the synthetic entity in the SAME transaction as the mutual and fires afterCreateEntityHook — never an async CREATE_ENTITY event', async () => {
    const {
      container,
      mutualRepository,
      dynamodbClient,
      entityServiceLifeCycle,
      publishEvent,
    } = buildContainer(mutualWithAsEntity);

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([]);
    // The old low-level path must NOT be used once asEntity is set.
    expect(mutualRepository.createMutual).not.toHaveBeenCalled();

    expect(dynamodbClient.transactWriteItems).toHaveBeenCalledTimes(1);
    const { TransactItems } =
      dynamodbClient.transactWriteItems.mock.calls[0][0];
    // 3 mutual Put items + 2 entity Put items, merged into one transaction. Both land or
    // neither does — there is no state where the mutual exists without its projection.
    expect(TransactItems).toHaveLength(5);

    expect(entityServiceLifeCycle.afterCreateEntityHook).toHaveBeenCalledTimes(
      1,
    );
    const [entityArg, payloadArg] =
      entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0];
    expect(entityArg.entityType).toBe(TestEntity.ENROLLMENT);
    // Its mutuals: it has none.
    expect(payloadArg).toEqual({});

    expect(createEntityEventCalls(publishEvent)).toHaveLength(0);
  });

  it('regression: a mutual config without asEntity uses the old mutualRepository.createMutual path, completely unchanged', async () => {
    const {
      container,
      mutualRepository,
      dynamodbClient,
      entityServiceLifeCycle,
      publishEvent,
    } = buildContainer(mutualWithoutAsEntity);

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
    // None of the new asEntity machinery should ever be touched for this config.
    expect(dynamodbClient.transactWriteItems).not.toHaveBeenCalled();
    expect(entityServiceLifeCycle.afterCreateEntityHook).not.toHaveBeenCalled();
    expect(createEntityEventCalls(publishEvent)).toHaveLength(0);
  });

  it("storage narrowing: the target entity's own mutual fields (badgeIds) never get persisted as mutualData or entity data, but afterCreateEntityHook still receives them", async () => {
    const {
      container,
      mutualRepository,
      entityRepository,
      entityServiceLifeCycle,
    } = buildContainer(mutualWithAsEntityAndFurtherMutualFields, {
      data: () => ({ role: 'student', badgeIds: ['badge-1'] }),
      asEntityConfig: enrollmentWithBadgesConfig,
    });

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([]);

    const storedMutual =
      mutualRepository.createMutualTransactItems.mock.calls[0][0];
    expect(storedMutual.mutualData).toEqual({ role: 'student' });
    expect(storedMutual.mutualData).not.toHaveProperty('badgeIds');

    const storedEntity =
      entityRepository.createEntityTransactItems.mock.calls[0][0];
    expect(storedEntity.data).toEqual({ role: 'student' });
    expect(storedEntity.data).not.toHaveProperty('badgeIds');

    // The hook links them.
    const [, hookPayload] =
      entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0];
    expect(hookPayload).toEqual({ badgeIds: ['badge-1'] });
  });

  it('storage narrowing holds even when the target entity requires the mutual field', async () => {
    const {
      container,
      mutualRepository,
      entityRepository,
      entityServiceLifeCycle,
    } = buildContainer(mutualWithAsEntityAndRequiredMutualField, {
      data: () => ({ role: 'student', badgeIds: ['badge-1'] }),
      asEntityConfig: enrollmentWithRequiredBadgesConfig,
    });

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([]);

    // Required at create time, still never persisted — `badgeIds` is a relationship, and
    // relationship ids go stale the moment those relationships change.
    const storedMutual =
      mutualRepository.createMutualTransactItems.mock.calls[0][0];
    expect(storedMutual.mutualData).toEqual({ role: 'student' });
    const storedEntity =
      entityRepository.createEntityTransactItems.mock.calls[0][0];
    expect(storedEntity.data).toEqual({ role: 'student' });

    // ...but the hook must still see it, or the badges are never linked.
    const [, hookPayload] =
      entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0];
    expect(hookPayload).toEqual({ badgeIds: ['badge-1'] });
  });

  // An earlier attempt of this same event created the link and its
  // projection, then failed, possibly before the create hook sent the
  // projection's events. A successful run's lock skips later copies of an
  // event, so only such a retry finds a link created at its own publishedAt.
  it('runs the create hook again for a link an earlier attempt of this event created', async () => {
    const projection = {
      entityType: TestEntity.ENROLLMENT,
      entityId: 'mutual-1',
      data: { role: 'student' },
    };
    const getEntity = vi.fn(async (type: string) =>
      type === TestEntity.ENROLLMENT ? projection : { data: {} },
    );
    const listEntitiesByEntity = vi.fn().mockResolvedValue({
      items: [
        {
          entityId: 'course-1',
          mutualId: 'mutual-1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const { container, mutualRepository, entityServiceLifeCycle } =
      buildContainer(mutualWithAsEntity, { getEntity, listEntitiesByEntity });

    const result = await handler(container)(
      buildEvent({ mutualIds: ['course-1'] }),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(getEntity).toHaveBeenCalledWith(TestEntity.ENROLLMENT, 'mutual-1', {
      consistentRead: true,
      raw: true,
    });
    expect(entityServiceLifeCycle.afterCreateEntityHook).toHaveBeenCalledTimes(
      1,
    );
    const [entityArg, payloadArg] =
      entityServiceLifeCycle.afterCreateEntityHook.mock.calls[0];
    expect(entityArg).toBe(projection);
    // Its mutuals: it has none.
    expect(payloadArg).toEqual({});
    // Its mutualUpdatedAt is already this event's: nothing to update.
    expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
  });

  it('fails the run again when the re-run hook fails, so the event is retried', async () => {
    const getEntity = vi.fn(async (type: string) =>
      type === TestEntity.ENROLLMENT
        ? { entityType: TestEntity.ENROLLMENT, entityId: 'mutual-1', data: {} }
        : { data: {} },
    );
    const listEntitiesByEntity = vi.fn().mockResolvedValue({
      items: [
        {
          entityId: 'course-1',
          mutualId: 'mutual-1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const { container, entityServiceLifeCycle } = buildContainer(
      mutualWithAsEntity,
      { getEntity, listEntitiesByEntity },
    );
    entityServiceLifeCycle.afterCreateEntityHook.mockRejectedValue(
      new Error('EventBridge unavailable'),
    );

    const result = await handler(container)(
      buildEvent({ mutualIds: ['course-1'] }),
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-1' }]);
  });

  it('leaves a link an earlier event created alone', async () => {
    const listEntitiesByEntity = vi.fn().mockResolvedValue({
      items: [
        {
          entityId: 'course-1',
          mutualId: 'mutual-1',
          createdAt: '2025-12-31T00:00:00.000Z',
        },
      ],
    });
    const { container, entityServiceLifeCycle, mutualRepository } =
      buildContainer(mutualWithAsEntity, { listEntitiesByEntity });

    await handler(container)(buildEvent({ mutualIds: ['course-1'] }));

    expect(entityServiceLifeCycle.afterCreateEntityHook).not.toHaveBeenCalled();
    expect(mutualRepository.updateMutual).toHaveBeenCalledTimes(1);
  });

  // The links a field keeps are written back with what the processor makes
  // of their stored copy. An eventually consistent list can return a copy
  // from before a direct update to the link, and writing that back loses it.
  it('lists the current links strongly consistently', async () => {
    const listEntitiesByEntity = vi.fn().mockResolvedValue({ items: [] });
    const { container } = buildContainer(mutualWithAsEntity, {
      listEntitiesByEntity,
    });

    await handler(container)(buildEvent({ mutualIds: [] }));

    expect(listEntitiesByEntity).toHaveBeenCalledTimes(1);
    expect(listEntitiesByEntity.mock.calls[0][3]).toMatchObject({
      consistentRead: true,
    });
  });

  it('an already-existing mutual (toUpdateEntityIds) updates in place — no entity probe, no CREATE_ENTITY event', async () => {
    const existingMutualId = 'existing-mutual-ulid-1';
    const getEntity = vi.fn().mockResolvedValue({ data: {} });
    const listEntitiesByEntity = vi.fn().mockResolvedValue({
      items: [{ entityId: 'course-1', mutualId: existingMutualId }],
    });

    const { container, publishEvent, mutualRepository, dynamodbClient } =
      buildContainer(mutualWithAsEntity, { getEntity, listEntitiesByEntity });

    // `mutualIds: ['course-1']` matches the already-existing item above, so this lands in
    // `toUpdateEntityIds`, not `addedEntityIds`.
    const result = await handler(container)(
      buildEvent({ mutualIds: ['course-1'] }),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(mutualRepository.updateMutual).toHaveBeenCalledTimes(1);
    expect(dynamodbClient.transactWriteItems).not.toHaveBeenCalled();

    // A mutual that exists always has its synthetic entity — both were written by the same
    // transaction — so there is nothing to probe for and nothing to re-drive. The ordinary
    // byEntity lookup still happens; a lookup of the synthetic entity must not.
    expect(getEntity).not.toHaveBeenCalledWith(
      TestEntity.ENROLLMENT,
      existingMutualId,
    );
    expect(createEntityEventCalls(publishEvent)).toHaveLength(0);
  });

  it("stores the version of each entity's copy on the link", async () => {
    const getEntity = vi.fn(async (type: string) => ({
      data: {},
      updatedAt:
        type === TestEntity.STUDENT
          ? '2026-01-01T00:00:00.001Z'
          : '2026-01-01T00:00:00.002Z',
    }));
    const { container, mutualRepository } = buildContainer(mutualWithAsEntity, {
      getEntity,
    });

    await handler(container)(buildEvent());

    const [link] = mutualRepository.createMutualTransactItems.mock.calls[0];
    expect(link.dataUpdatedAt).toBe('2026-01-01T00:00:00.002Z');
    expect(link.byDataUpdatedAt).toBe('2026-01-01T00:00:00.001Z');
  });
});

describe('mutual-processor handler — its lock', () => {
  it('lasts as long as the Lambda has left, and releases with its owner', async () => {
    const { container, mutualRepository } = buildContainer(
      mutualWithoutAsEntity,
    );
    mutualRepository.createMutualLock.mockResolvedValue('owner-1');

    const result = await handler(container)(buildEvent(), {
      getRemainingTimeInMillis: () => 30_000,
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutualLock).toHaveBeenCalledWith(
      expect.objectContaining({ expiresInSeconds: 35 }),
    );
    expect(mutualRepository.deleteMutualLock).toHaveBeenCalledTimes(1);
    expect(mutualRepository.deleteMutualLock).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'owner-1' }),
    );
  });

  it("releases nothing when it couldn't take the lock", async () => {
    const { container, mutualRepository } = buildContainer(
      mutualWithoutAsEntity,
    );
    mutualRepository.createMutualLock.mockRejectedValue(
      new StandardError(
        StandardErrorCode.RETRYABLE_MUTUAL_LOCK_CONFLICT,
        'held',
      ),
    );

    const result = await handler(container)(buildEvent());

    // Retried later, and the holder's lock is left alone.
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-1' }]);
    expect(mutualRepository.deleteMutualLock).not.toHaveBeenCalled();
    expect(mutualRepository.expireMutualLock).not.toHaveBeenCalled();
  });

  // A released lock keeps the event's version, so the event's retry, at the
  // same version, would be skipped as a duplicate. Expired, it can take it.
  it('expires its own lock, not releases it, when processing fails', async () => {
    const { container, mutualRepository, entityRepository } = buildContainer(
      mutualWithoutAsEntity,
    );
    mutualRepository.createMutualLock.mockResolvedValue('owner-2');
    entityRepository.getEntity.mockRejectedValue(new Error('boom'));

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-1' }]);
    expect(mutualRepository.expireMutualLock).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'owner-2' }),
    );
    expect(mutualRepository.deleteMutualLock).not.toHaveBeenCalled();
  });

  it('expires its own lock when the processed event is not sent', async () => {
    const { container, mutualRepository, publishEvent } = buildContainer(
      mutualWithoutAsEntity,
    );
    mutualRepository.createMutualLock.mockResolvedValue('owner-3');
    publishEvent.mockRejectedValue(new Error('not sent'));

    const result = await handler(container)(buildEvent());

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-1' }]);
    expect(mutualRepository.expireMutualLock).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'owner-3' }),
    );
    expect(mutualRepository.deleteMutualLock).not.toHaveBeenCalled();
  });
});

// The processor against the real lock: a run that fails after taking it must
// not leave its retry, at the same version, skipped as a duplicate.
describe("mutual-processor handler — a failed run's retry, against the real lock", () => {
  const TABLE_NAME = getTableName();
  const lockClient = createDynamoDbClient();
  // Locks read no DbUtils.
  const lockRepo = new MutualRepository(TABLE_NAME, lockClient, {} as DbUtils);

  beforeAll(async () => {
    await createTestTable(TABLE_NAME, lockClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, lockClient);
  }, 60000);

  it('runs the retry of a run that failed after taking the lock, then skips a duplicate', async () => {
    const getEntity = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ data: {} });
    const { container, mutualRepository, publishEvent } = buildContainer(
      mutualWithoutAsEntity,
      { getEntity },
    );
    mutualRepository.createMutualLock.mockImplementation((args) =>
      lockRepo.createMutualLock(args),
    );
    mutualRepository.expireMutualLock.mockImplementation((args) =>
      lockRepo.expireMutualLock(args),
    );
    mutualRepository.deleteMutualLock.mockImplementation((args) =>
      lockRepo.deleteMutualLock(args),
    );
    const run = handler(container);
    const processedEvents = () =>
      publishEvent.mock.calls.filter(
        ([arg]) =>
          arg.event?.DetailType ===
          EVENT.CORE.ENTITY_MUTUAL_PROCESSED.DetailType,
      );

    // The first run fails after taking the lock, so SQS retries the event.
    expect((await run(buildEvent())).batchItemFailures).toEqual([
      { itemIdentifier: 'msg-1' },
    ]);
    expect(processedEvents()).toHaveLength(0);

    // The retry, at the same version, takes the lock and runs.
    expect((await run(buildEvent())).batchItemFailures).toEqual([]);
    expect(processedEvents()).toHaveLength(1);

    // A duplicate of the run that succeeded is skipped.
    expect((await run(buildEvent())).batchItemFailures).toEqual([]);
    expect(processedEvents()).toHaveLength(1);
  });
});

// DynamoDB cancels a transaction with one exception for every reason. Only a
// failed condition means the event is out of date; anything else wrote
// nothing, and has to be retried.
describe('mutual-processor handler — a cancelled transaction', () => {
  const cancelled = (...codes: string[]) =>
    new TransactionCanceledException({
      message: 'Transaction cancelled',
      $metadata: {},
      CancellationReasons: codes.map((Code) => ({ Code })),
    });
  const failed = [{ itemIdentifier: 'msg-1' }];

  it.each([
    ['a conflicting write', ['None', 'TransactionConflict', 'None'], failed],
    ['throttling', ['ThrottlingError', 'None', 'None'], failed],
    ['no reason given', [], failed],
    ['an out-of-date event', ['ConditionalCheckFailed', 'None', 'None'], []],
  ])('when adding a link, after %s', async (_name, codes, expectedFailures) => {
    for (const mutualConfig of [mutualWithoutAsEntity, mutualWithAsEntity]) {
      const { container, mutualRepository, dynamodbClient } =
        buildContainer(mutualConfig);
      mutualRepository.createMutual.mockRejectedValue(cancelled(...codes));
      dynamodbClient.transactWriteItems.mockRejectedValue(cancelled(...codes));

      const result = await handler(container)(buildEvent());

      expect(result.batchItemFailures).toEqual(expectedFailures);
      // Released at its version, the lock would skip the retry.
      expect(mutualRepository.deleteMutualLock).toHaveBeenCalledTimes(
        expectedFailures.length ? 0 : 1,
      );
    }
  });

  describe('against the real table', () => {
    const TABLE_NAME = getTableName();
    const client = createDynamoDbClient();
    const repository = new MutualRepository(
      TABLE_NAME,
      client,
      new DbUtils(client),
    );

    beforeAll(async () => {
      await createTestTable(TABLE_NAME, client);
    }, 60000);

    afterAll(async () => {
      await deleteTestTable(TABLE_NAME, client);
    }, 60000);

    it('adds and removes links on the retry of an event that met a conflict', async () => {
      const { container } = buildContainer(mutualWithoutAsEntity);
      Object.assign(container, { mutualRepository: repository });
      const run = (mutualIds: string[], publishedAt: string) =>
        handler(container)(buildEvent({ mutualIds, publishedAt }));
      const courses = async () => {
        const { items } = await repository.listEntitiesByEntity(
          TestEntity.STUDENT as unknown as EntityType,
          'student-1',
          TestEntity.COURSE as unknown as EntityType,
          { consistentRead: true },
        );
        return items.map((link) => link.entityId).sort();
      };
      await run(['a', 'b'], '2026-01-01T00:00:01.000Z');
      expect(await courses()).toEqual(['a', 'b']);

      // Adding `c` and removing the others all conflict the first time. No
      // link is kept: a kept link's write already reported conflicts.
      // LocalStack never reports a conflict itself.
      const update = () => run(['c'], '2026-01-01T00:00:02.000Z');
      const transact = vi
        .spyOn(client, 'transactWriteItems')
        .mockImplementation(async () => {
          throw cancelled('TransactionConflict', 'None', 'None');
        });
      expect((await update()).batchItemFailures).toEqual(failed);
      expect(await courses()).toEqual(['a', 'b']);
      transact.mockRestore();

      expect((await update()).batchItemFailures).toEqual([]);
      expect(await courses()).toEqual(['c']);
    });
  });
});

// A field update keeps the links that are still in the list. Their stored
// mutualData must survive: a processor gets each one as stored, and a field
// without a processor only stamps them with the event's mutualUpdatedAt.
describe('mutual-processor handler — links the update keeps', () => {
  const roles = defineMutual({
    name: 'student-course',
    between: ['student', 'course'],
    data: z.object({
      role: z.enum(['student', 'auditor', 'assistant']),
      invitedBy: z.string().optional(),
    }),
  });
  const stored = (entityId: string, mutualData: Record<string, unknown>) => ({
    entityId,
    mutualId: `m-${entityId}`,
    data: { title: entityId },
    mutualData,
    createdAt: '2025-06-01T00:00:00.000Z',
    updatedAt: '2025-07-01T00:00:00.000Z',
    mutualUpdatedAt: '2025-08-01T00:00:00.000Z',
  });
  const listed = () =>
    vi.fn().mockResolvedValue({
      items: [
        stored('a', { role: 'assistant' }),
        stored('c', { role: 'auditor', invitedBy: 'teacher-1' }),
      ],
    });
  const updates = (updateMutual: ReturnType<typeof vi.fn>) =>
    Object.fromEntries(
      updateMutual.mock.calls.map(([, , , id, toUpdate]) => [id, toUpdate]),
    );
  const updatedData = (updateMutual: ReturnType<typeof vi.fn>) =>
    Object.fromEntries(
      updateMutual.mock.calls.map(([, , , id, { mutualData }]) => [
        id,
        mutualData,
      ]),
    );

  // A kept mutual's result is a change to it: it's parsed before updateMutual
  // merges it, and what it leaves out, defaults included, stays as stored.
  it('writes only what the result for a kept mutual names, without the defaults', async () => {
    const withDefault = defineMutual({
      name: 'student-course',
      between: ['student', 'course'],
      data: z.object({
        role: z.enum(['student', 'auditor', 'assistant']).default('student'),
        invitedBy: z.string().optional(),
      }),
    });
    const { container, mutualRepository } = buildContainer(withDefault, {
      data: () => ({ invitedBy: 'teacher-2' }),
      listEntitiesByEntity: listed(),
    });

    const result = await handler(container)(
      buildEvent({ mutualIds: ['a', 'c'] }),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(updatedData(mutualRepository.updateMutual)).toEqual({
      a: { invitedBy: 'teacher-2' },
      c: { invitedBy: 'teacher-2' },
    });
  });

  it('writes nothing, and fails the event, when the mutual refuses a result', async () => {
    const { container, mutualRepository } = buildContainer(roles, {
      data: () => ({ role: 'principal' }),
      listEntitiesByEntity: listed(),
    });

    const result = await handler(container)(
      buildEvent({ mutualIds: ['a', 'c'] }),
    );

    expect(result.batchItemFailures).toHaveLength(1);
    expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
  });

  describe('stored as an entity with rules', () => {
    const asEnrollment = defineMutual({
      name: 'student-course',
      between: ['student', 'course'],
      asEntity: 'enrollment',
    });
    const enrollment = defineEntity('enrollment', {
      fields: { role: z.string(), grade: z.string().optional() },
      rules: {
        auditorsHaveNoGrade: {
          fields: ['role', 'grade'],
          check: ({ role, grade }) => role !== 'auditor' || !grade,
          message: "An auditor can't have a grade",
        },
      },
    });
    const build = (grade?: string) =>
      buildContainer(asEnrollment, {
        data: () => ({ role: 'auditor' }),
        asEntityConfig: enrollment,
        listEntitiesByEntity: vi.fn().mockResolvedValue({
          items: [stored('a', { role: 'student', ...(grade && { grade }) })],
        }),
      });
    const lost = new StandardError(
      StandardErrorCode.MUTUAL_NOT_FOUND,
      'Mutual not found',
    );

    it('writes nothing, and fails the event, when a rule of it breaks', async () => {
      const { container, mutualRepository } = build('B');
      const result = await handler(container)(buildEvent({ mutualIds: ['a'] }));

      expect(result.batchItemFailures).toHaveLength(1);
      expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
    });

    it('writes only while the mutual stays as it was checked', async () => {
      const { container, mutualRepository } = build();
      const result = await handler(container)(buildEvent({ mutualIds: ['a'] }));

      expect(result.batchItemFailures).toHaveLength(0);
      const [, , , , , opts] = mutualRepository.updateMutual.mock.calls[0];
      expect(opts.ConditionExpression).toContain(
        '#mutualUpdatedAt = :guardedAt',
      );
      expect(opts.ExpressionAttributeValues[':guardedAt']).toEqual({
        S: '2025-08-01T00:00:00.000Z',
      });
    });

    it('checks a mutual changed meanwhile again', async () => {
      const { container, mutualRepository } = build();
      mutualRepository.updateMutual.mockRejectedValueOnce(lost);
      const getMutual = vi.fn().mockResolvedValue({
        ...stored('a', { role: 'student', grade: 'B' }),
        mutualUpdatedAt: '2025-09-01T00:00:00.000Z',
      });
      Object.assign(mutualRepository, { getMutual });
      const result = await handler(container)(buildEvent({ mutualIds: ['a'] }));

      expect(getMutual).toHaveBeenCalledTimes(1);
      expect(mutualRepository.updateMutual).toHaveBeenCalledTimes(1);
      expect(result.batchItemFailures).toHaveLength(1);
    });

    it('leaves a mutual written by something newer alone', async () => {
      const { container, mutualRepository } = build();
      mutualRepository.updateMutual.mockRejectedValueOnce(lost);
      Object.assign(mutualRepository, {
        getMutual: vi.fn().mockResolvedValue({
          ...stored('a', { role: 'student' }),
          mutualUpdatedAt: '2026-02-01T00:00:00.000Z',
        }),
      });
      const result = await handler(container)(buildEvent({ mutualIds: ['a'] }));

      expect(result.batchItemFailures).toHaveLength(0);
      expect(mutualRepository.updateMutual).toHaveBeenCalledTimes(1);
    });
  });

  it('gives the processor each kept link as stored, so it can keep its data', async () => {
    const data = vi.fn(({ current }: LinkData) =>
      current?.role ? current : { role: 'student' },
    );
    const { container, mutualRepository } = buildContainer(roles, {
      data,
      listEntitiesByEntity: listed(),
    });

    const result = await handler(container)(
      buildEvent({ mutualIds: ['a', 'c', 'd'] }),
    );

    expect(result.batchItemFailures).toEqual([]);
    // Both keep the data they have, so neither is written.
    expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
    expect(data).toHaveBeenCalledWith({
      id: 'c',
      ids: ['a', 'c', 'd'],
      current: { role: 'auditor', invitedBy: 'teacher-1' },
      sent: undefined,
      context: undefined,
    });
    // The new link starts from nothing, as before.
    expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
  });

  it('still lets a processor that ignores the stored link recompute it', async () => {
    const { container, mutualRepository } = buildContainer(roles, {
      data: () => ({ role: 'student' }),
      listEntitiesByEntity: listed(),
    });

    await handler(container)(buildEvent({ mutualIds: ['a', 'c'] }));

    expect(updatedData(mutualRepository.updateMutual)).toEqual({
      a: { role: 'student' },
      c: { role: 'student' },
    });
  });

  // Both schemas require `role`; the asEntity one through its createSchema.
  it.each([
    [
      'a mutual',
      defineMutual({
        name: 'student-course',
        between: ['student', 'course'],
        data: z.object({ role: z.string() }),
      }),
    ],
    ['an asEntity mutual', mutualWithAsEntity],
  ])(
    'only stamps the kept links of %s that both sides edit, when the field has no processor, even if the schema requires a field',
    async (_name, mutualConfig) => {
      const { container, mutualRepository } = buildContainer(mutualConfig, {
        noData: true,
        bothSides: true,
        listEntitiesByEntity: listed(),
      });

      const result = await handler(container)(
        buildEvent({ mutualIds: ['a', 'c'] }),
      );

      expect(result.batchItemFailures).toEqual([]);
      // `{}` writes no mutualData keys, so each link keeps what it has. The
      // stamp stops an older event that arrives late from deleting it.
      expect(updates(mutualRepository.updateMutual)).toEqual({
        a: { mutualData: {}, mutualUpdatedAt: '2026-01-01T00:00:00.000Z' },
        c: { mutualData: {}, mutualUpdatedAt: '2026-01-01T00:00:00.000Z' },
      });
      // Like any update, the stamp lands only over an older mutualUpdatedAt.
      for (const call of mutualRepository.updateMutual.mock.calls) {
        expect(call[5]).toMatchObject({
          ConditionExpression:
            'attribute_exists(PK) AND #mutualUpdatedAt < :publishedAt',
          ExpressionAttributeValues: {
            ':publishedAt': { S: '2026-01-01T00:00:00.000Z' },
          },
        });
      }
    },
  );

  it('still creates a new link next to the kept ones when the field has no processor', async () => {
    const { container, mutualRepository } = buildContainer(
      defineMutual({
        name: 'student-course',
        between: ['student', 'course'],
        data: z.object({ role: z.string() }).partial(),
      }),
      { noData: true, listEntitiesByEntity: listed() },
    );

    const result = await handler(container)(
      buildEvent({ mutualIds: ['a', 'c', 'd'] }),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
    expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
  });

  it('writes only the kept links whose data changes', async () => {
    const { container, mutualRepository } = buildContainer(roles, {
      data: () => ({ role: 'assistant' }),
      listEntitiesByEntity: listed(),
    });

    await handler(container)(buildEvent({ mutualIds: ['a', 'c'] }));

    expect(updatedData(mutualRepository.updateMutual)).toEqual({
      c: { role: 'assistant' },
    });
  });

  it('writes a link whose stored data the processor edits in place', async () => {
    const { container, mutualRepository } = buildContainer(roles, {
      data: ({ current }) => {
        (current as Record<string, unknown>).role = 'student';
        return current as Record<string, unknown>;
      },
      listEntitiesByEntity: listed(),
    });

    await handler(container)(buildEvent({ mutualIds: ['a'] }));

    expect(updatedData(mutualRepository.updateMutual)).toEqual({
      a: { role: 'student' },
    });
  });
});

// Skipping an unchanged link leaves its mutualUpdatedAt behind, so an older
// event that arrives late mustn't be able to delete it. Against the real
// table: the lock turns away the same side's older events, and a link that
// both sides edit is still stamped.
describe('mutual-processor handler — an older event that arrives late', () => {
  const TABLE_NAME = getTableName();
  const client = createDynamoDbClient();
  const repository = new MutualRepository(
    TABLE_NAME,
    client,
    new DbUtils(client),
  );
  const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;

  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  }, 60000);

  const setUp = (opts: { bothSides?: boolean } = {}) => {
    const { container } = buildContainer(mutualWithoutAsEntity, opts);
    Object.assign(container, { mutualRepository: repository });
    const send = async (detail: Partial<EventDetailBody>) => {
      const result = await handler(container)(buildEvent(detail));
      expect(result.batchItemFailures).toEqual([]);
    };
    const links = async (studentId: string) => {
      const { items } = await repository.listEntitiesByEntity(
        TestEntity.STUDENT as unknown as EntityType,
        studentId,
        TestEntity.COURSE as unknown as EntityType,
        { consistentRead: true },
      );
      return Object.fromEntries(
        items.map((link) => [link.entityId, link.mutualUpdatedAt]),
      );
    };
    return { send, links };
  };

  it("from the same side, can't delete a link that was left unwritten", async () => {
    const { send, links } = setUp();
    const student = { byEntityId: 's1' };
    await send({ ...student, mutualIds: ['a', 'b'], publishedAt: at(1) });
    await send({ ...student, mutualIds: ['a', 'b', 'c'], publishedAt: at(3) });
    // Only the new link was written.
    const expected = { a: at(1), b: at(1), c: at(3) };
    expect(await links('s1')).toEqual(expected);

    await send({ ...student, mutualIds: [], publishedAt: at(2) });
    expect(await links('s1')).toEqual(expected);

    // A newer event still deletes it.
    await send({ ...student, mutualIds: ['c'], publishedAt: at(4) });
    expect(await links('s1')).toEqual({ c: at(3) });
  });

  it("from the other side, can't delete a link the newer event kept", async () => {
    const { send, links } = setUp({ bothSides: true });
    const student = { byEntityId: 's2' };
    await send({ ...student, mutualIds: ['d'], publishedAt: at(1) });
    await send({ ...student, mutualIds: ['d'], publishedAt: at(3) });

    await send({
      byEntityType: TestEntity.COURSE as unknown as EntityType,
      byEntityId: 'd',
      entityType: TestEntity.STUDENT as unknown as EntityType,
      field: 'studentIds',
      mutualIds: [],
      publishedAt: at(2),
    });

    expect(await links('s2')).toEqual({ d: at(3) });
  });
});

// A removed link keeps its row for a while, with a mutualUpdatedAt that
// decides whether an event may create the link again. Against the real table.
describe('mutual-processor handler — a link removed, then added again', () => {
  const TABLE_NAME = getTableName();
  const client = createDynamoDbClient();
  const repository = new MutualRepository(
    TABLE_NAME,
    client,
    new DbUtils(client),
  );
  const STUDENT = TestEntity.STUDENT as unknown as EntityType;
  const COURSE = TestEntity.COURSE as unknown as EntityType;
  // All published before any of them is processed.
  const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;

  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  }, 60000);

  const setUp = (studentId: string) => {
    const { container } = buildContainer(mutualWithoutAsEntity, {
      bothSides: true,
    });
    Object.assign(container, { mutualRepository: repository });
    const send = async (detail: Partial<EventDetailBody>) => {
      const result = await handler(container)(buildEvent(detail));
      expect(result.batchItemFailures).toEqual([]);
    };
    return {
      setCourses: (mutualIds: string[], publishedAt: string) =>
        send({ byEntityId: studentId, mutualIds, publishedAt }),
      setStudentsOf: (
        courseId: string,
        mutualIds: string[],
        publishedAt: string,
      ) =>
        send({
          byEntityType: COURSE,
          byEntityId: courseId,
          entityType: STUDENT,
          field: 'studentIds',
          mutualIds,
          publishedAt,
        }),
      courses: async () => {
        const { items } = await repository.listEntitiesByEntity(
          STUDENT,
          studentId,
          COURSE,
          { consistentRead: true },
        );
        return items.map((link) => link.entityId);
      },
    };
  };

  it('is added back by a newer event published before the removal ran', async () => {
    const { setCourses, courses } = setUp('r1');
    await setCourses(['a'], at(1));
    await setCourses([], at(2));
    expect(await courses()).toEqual([]);

    await setCourses(['a'], at(3));

    expect(await courses()).toEqual(['a']);
  });

  it("isn't added back by an older event from the other side", async () => {
    const { setCourses, setStudentsOf, courses } = setUp('r2');
    await setCourses(['b'], at(1));
    await setCourses([], at(3));

    await setStudentsOf('b', ['r2'], at(2));

    expect(await courses()).toEqual([]);
  });

  it("isn't added back by an event older than a direct removal", async () => {
    const { setCourses, setStudentsOf, courses } = setUp('r3');
    await setCourses(['c'], at(1));
    await repository.deleteMutual(STUDENT, 'r3', COURSE, 'c');

    await setStudentsOf('c', ['r3'], at(2));

    expect(await courses()).toEqual([]);
  });
});

// An entity deleted and created again under the same id: the deleted one's
// link under it stays until that link's own removal is replicated, which can
// come after the new entity's event. A link keeps the createdAt of the entity
// it's stored under, which tells them apart.
describe("mutual-processor handler — an entity created again under a deleted entity's id", () => {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const before = '2025-12-31T00:00:00.000Z';
  const setUp = (
    link: Record<string, unknown> = {},
    getEntity = vi.fn().mockResolvedValue({ data: {}, createdAt }),
  ) => {
    const listEntitiesByEntity = vi.fn().mockResolvedValue({
      items: [
        {
          entityId: 'course-1',
          mutualId: 'deleted-entity-link',
          mutualData: { role: 'student' },
          createdAt: before,
          byEntityCreatedAt: before,
          ...link,
        },
      ],
    });
    const built = buildContainer(mutualWithoutAsEntity, {
      getEntity,
      listEntitiesByEntity,
    });
    const deleteMutual = vi.fn().mockResolvedValue(undefined);
    Object.assign(built.mutualRepository, { deleteMutual });
    return { ...built, deleteMutual };
  };
  const run = (container: DependencyContainer, mutualIds: string[]) =>
    handler(container)(buildEvent({ mutualIds, publishedAt: createdAt }));

  it("makes a link the field keeps again, replacing the deleted entity's relationship", async () => {
    const { container, mutualRepository } = setUp();

    expect((await run(container, ['course-1'])).batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
    expect(mutualRepository.createMutual.mock.calls[0][7]).toMatchObject({
      byEntityCreatedAt: createdAt,
      entityCreatedAt: createdAt,
      replacesMutualId: 'deleted-entity-link',
    });
    expect(mutualRepository.updateMutual).not.toHaveBeenCalled();
  });

  it('leaves a link the field drops to its own removal', async () => {
    const { container, deleteMutual } = setUp();

    expect((await run(container, [])).batchItemFailures).toEqual([]);
    expect(deleteMutual).not.toHaveBeenCalled();
  });

  it("takes a link made before links kept the createdAt as the entity's", async () => {
    const { container, mutualRepository } = setUp({
      byEntityCreatedAt: undefined,
    });

    expect((await run(container, ['course-1'])).batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutual).not.toHaveBeenCalled();
  });

  // The entity is read strongly consistently only when a decision rests on
  // its createdAt.
  it('reads no entity strongly consistently when every link matches', async () => {
    const getEntity = vi.fn().mockResolvedValue({ data: {}, createdAt });
    const { container, mutualRepository } = setUp(
      { mutualId: 'live-link', byEntityCreatedAt: createdAt },
      getEntity,
    );

    expect((await run(container, ['course-1'])).batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutual).not.toHaveBeenCalled();
    expect(
      getEntity.mock.calls.filter(([, , opts]) => opts?.consistentRead),
    ).toEqual([]);
  });

  // As before links kept the createdAt: each entity read eventually
  // consistently, and strongly consistently once after the write.
  it('reads as before when it adds a link', async () => {
    const getEntity = vi.fn().mockResolvedValue({ data: {}, createdAt });
    const { container, mutualRepository } = setUp({}, getEntity);
    mutualRepository.listEntitiesByEntity.mockResolvedValue({ items: [] });

    expect((await run(container, ['course-1'])).batchItemFailures).toEqual([]);
    expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
    const strong = getEntity.mock.calls.filter(
      ([, , opts]) => opts?.consistentRead,
    );
    expect(strong).toHaveLength(2);
    expect(getEntity.mock.calls).toHaveLength(4);
  });

  // Right after the delete and the new create, a lagging copy of the
  // entity can still be the deleted one.
  describe('when an eventually consistent read returns the deleted entity', () => {
    const lagging = () =>
      vi.fn(
        async (
          _type: unknown,
          _id: unknown,
          opts?: { consistentRead?: boolean },
        ) => ({
          data: {},
          createdAt: opts?.consistentRead ? createdAt : before,
        }),
      );
    const live = { mutualId: 'live-link', byEntityCreatedAt: createdAt };

    it('keeps a live link, and corrects the createdAt a new one kept', async () => {
      const { container, mutualRepository } = setUp(live, lagging());

      expect(
        (await run(container, ['course-1', 'course-2'])).batchItemFailures,
      ).toEqual([]);
      expect(mutualRepository.createMutual).toHaveBeenCalledTimes(1);
      const [call] = mutualRepository.createMutual.mock.calls;
      expect(call[4]).toBe('course-2');
      // The entity was read again to judge the live link; the new link's
      // target wasn't, so the check after the write corrects it.
      expect(call[7]).toMatchObject({
        byEntityCreatedAt: createdAt,
        entityCreatedAt: before,
        replacesMutualId: undefined,
      });
      expect(mutualRepository.restampLink).toHaveBeenCalledTimes(1);
      expect(mutualRepository.restampLink.mock.calls[0][1]).toEqual({
        byEntity: undefined,
        entity: createdAt,
      });
    });

    it('deletes a live link the field drops', async () => {
      const { container, deleteMutual } = setUp(live, lagging());

      expect((await run(container, [])).batchItemFailures).toEqual([]);
      expect(deleteMutual).toHaveBeenCalledTimes(1);
    });
  });

  describe('against the real table', () => {
    const TABLE_NAME = getTableName();
    const client = createDynamoDbClient();
    const repository = new MutualRepository(
      TABLE_NAME,
      client,
      new DbUtils(client),
    );
    beforeAll(async () => {
      await createTestTable(TABLE_NAME, client);
    }, 60000);
    afterAll(async () => {
      await deleteTestTable(TABLE_NAME, client);
    }, 60000);

    const get = async (PK: string, SK: string) =>
      (
        await client.getItem({
          TableName: TABLE_NAME,
          Key: { PK: { S: PK }, SK: { S: SK } },
          ConsistentRead: true,
        })
      ).Item;

    it('leaves no item of the relationship it replaced', async () => {
      const deleted = await repository.createMutual(
        TestEntity.STUDENT as unknown as EntityType,
        'student-1',
        {},
        TestEntity.COURSE as unknown as EntityType,
        'course-1',
        {},
        { role: 'student' },
        {
          createAndUpdateDatetime: new Date(before),
          byEntityCreatedAt: before,
          entityCreatedAt: before,
        },
      );
      const { container } = setUp();
      Object.assign(container, { mutualRepository: repository });

      expect((await run(container, ['course-1'])).batchItemFailures).toEqual(
        [],
      );

      expect(await get(deleted.mainPk, '#METADATA#')).toBeUndefined();
      const { items } = await repository.listEntitiesByEntity(
        TestEntity.STUDENT as unknown as EntityType,
        'student-1',
        TestEntity.COURSE as unknown as EntityType,
        { consistentRead: true },
      );
      expect(items).toHaveLength(1);
      const [link] = items;
      expect(link.mutualId).not.toBe(deleted.mutualId);
      expect(link.byEntityCreatedAt).toBe(createdAt);
      expect(await get(link.mainPk, '#METADATA#')).toBeDefined();
      const reversed = await get('course#course-1', 'student#student-1');
      expect(reversed?.R2PK?.S).toBe(link.mainPk);
      expect(reversed?.byEntityCreatedAt?.S).toBe(createdAt);
    });
  });
});
