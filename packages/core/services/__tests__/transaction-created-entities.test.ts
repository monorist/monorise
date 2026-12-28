import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, defineEntity } from '../../../base';
import type { EntityConfigs } from '../../helpers/entity-config';
import { MutualService, entityInTransactionKey } from '../mutual.service';
import { TransactionService } from '../transaction.service';

// A transactional createMutual that links to an entity created earlier in
// the same transaction: that entity isn't in the table until the commit, so
// its data has to come from the transaction itself.
const student = 'student' as unknown as EntityType;
const course = 'course' as unknown as EntityType;

const EntityConfig = {
  student: defineEntity('student', {
    displayName: 'Student',
    fields: {
      name: z.string().optional(),
    },
  }),
  course: defineEntity('course', {
    displayName: 'Course',
    fields: {
      title: z.string().optional(),
    },
  }),
} as unknown as EntityConfigs;

describe('createMutual with an entity created in the same transaction', () => {
  it('takes that entity from the transaction instead of reading it', async () => {
    const entityRepository = {
      getEntity: vi.fn().mockResolvedValue({
        data: { name: 'Ada' },
        updatedAt: '2026-11-25T00:00:00.000Z',
      }),
      createEntityTransactItems: vi.fn().mockReturnValue([]),
    };
    const service = new MutualService(
      EntityConfig as never,
      entityRepository as never,
      {
        checkMutualExist: vi.fn().mockResolvedValue(undefined),
        createMutualTransactItems: vi.fn().mockReturnValue([]),
      } as never,
      vi.fn() as never,
      {} as never,
      {} as never,
    );

    const { mutual } = await service.prepareCreateMutual({
      byEntityType: student,
      byEntityId: 's1',
      entityType: course,
      entityId: 'c1',
      mutualPayload: {},
      options: {
        entitiesInTransaction: new Map([
          [
            entityInTransactionKey(course, 'c1'),
            {
              data: { title: 'Maths' },
              updatedAt: '2026-11-26T00:00:00.000Z',
            },
          ],
        ]),
      },
    });

    // Only the student, which already exists, is read.
    expect(entityRepository.getEntity).toHaveBeenCalledTimes(1);
    expect(entityRepository.getEntity).toHaveBeenCalledWith(student, 's1', {
      raw: true,
    });
    expect(mutual.byData).toEqual({ name: 'Ada' });
    expect(mutual.data).toEqual({ title: 'Maths' });
    // Each copy's version, from where its data came.
    expect(mutual.byDataUpdatedAt).toBe('2026-11-25T00:00:00.000Z');
    expect(mutual.dataUpdatedAt).toBe('2026-11-26T00:00:00.000Z');
  });

  it('passes the entities a transaction creates to its createMutual operations', async () => {
    const prepareCreateMutual = vi.fn(async () => ({
      mutual: {
        mutualId: 'm1',
        data: { title: 'Maths' },
        mutualData: {},
        createdAt: '2026-11-26T00:00:00.000Z',
        updatedAt: '2026-11-26T00:00:00.000Z',
        mutualUpdatedAt: '2026-11-26T00:00:00.000Z',
      },
      entity: undefined,
      transactItems: [],
      parsedMutualPayload: {},
    }));
    const service = new TransactionService(
      EntityConfig,
      [],
      {
        createEntityTransactItems: () => [
          { Put: { TableName: 't', Item: {} } },
        ],
      } as never,
      { transactWriteItems: vi.fn(async () => ({})) } as never,
      vi.fn(async () => {}) as never,
      { afterCreateEntityHook: vi.fn() } as never,
      { relationEvents: () => [] } as never,
      {
        prepareCreateMutual,
        refreshNewLinks: vi.fn(async () => undefined),
      } as never,
    );

    // The createMutual comes first: the order inside one transaction doesn't
    // matter, since it all commits together.
    await service.executeTransaction([
      {
        operation: 'createMutual',
        byEntityType: student,
        byEntityId: 's1',
        entityType: course,
        entityId: 'c1',
      },
      {
        operation: 'createEntity',
        entityType: course,
        entityId: 'c1',
        payload: { title: 'Maths' },
      },
    ] as never);

    expect(prepareCreateMutual).toHaveBeenCalledWith(
      expect.objectContaining({
        options: {
          entitiesInTransaction: new Map([
            [
              'course#c1',
              { data: { title: 'Maths' }, updatedAt: expect.any(String) },
            ],
          ]),
        },
      }),
    );
  });
});
