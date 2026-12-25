import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { TransactionService } from '../transaction.service';

// TransactWriteItems returns no item values, so update, adjust and
// updateMutual results are read back after the commit. An eventually
// consistent read there can return the item as it was before the commit,
// and the result would carry the old values under the new updatedAt.
const wallet = 'wallet' as unknown as EntityType;
const student = 'student' as unknown as EntityType;
const course = 'course' as unknown as EntityType;

const EntityConfig = {
  wallet: createEntityConfig({
    name: 'wallet',
    displayName: 'Wallet',
    baseSchema: z.object({ label: z.string(), balance: z.number() }).partial(),
  }),
  student: createEntityConfig({
    name: 'student',
    displayName: 'Student',
    baseSchema: z.object({ name: z.string() }).partial(),
  }),
  course: createEntityConfig({
    name: 'course',
    displayName: 'Course',
    baseSchema: z.object({ title: z.string() }).partial(),
  }),
} as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>;

const buildService = (mutualService?: object) => {
  const entityRepository = {
    TABLE_NAME: 't',
    toUpdate: vi.fn(() => ({
      UpdateExpression: 'SET #data.#label = :label',
      ExpressionAttributeNames: { '#data': 'data', '#label': 'label' },
      ExpressionAttributeValues: { ':label': { S: 'Main' } },
    })),
    toAdjustUpdate: vi.fn(() => ({
      UpdateExpression: 'ADD #data.#balance :balance',
      ExpressionAttributeNames: { '#data': 'data', '#balance': 'balance' },
      ExpressionAttributeValues: { ':balance': { N: '5' } },
    })),
    getEntity: vi.fn(async () => ({ data: { label: 'Main', balance: 15 } })),
  };
  const service = new TransactionService(
    EntityConfig,
    [],
    entityRepository as never,
    { transactWriteItems: vi.fn(async () => ({})) } as never,
    vi.fn(async () => {}) as never,
    {} as never,
    {} as never,
    mutualService as never,
  );
  return { service, entityRepository };
};

describe('TransactionService — post-commit read-back', () => {
  it('reads adjusted and updated entities strongly consistently', async () => {
    const { service, entityRepository } = buildService();

    const { results } = await service.executeTransaction([
      {
        operation: 'adjustEntity',
        entityType: wallet,
        entityId: 'w1',
        adjustments: { balance: 5 },
      },
      {
        operation: 'updateEntity',
        entityType: wallet,
        entityId: 'w2',
        payload: { label: 'Main' },
      },
    ]);

    expect(entityRepository.getEntity).toHaveBeenCalledWith(wallet, 'w1', {
      consistentRead: true,
    });
    expect(entityRepository.getEntity).toHaveBeenCalledWith(wallet, 'w2', {
      consistentRead: true,
    });
    expect(results[0]).toMatchObject({
      operation: 'adjustEntity',
      data: { label: 'Main', balance: 15 },
    });
    expect(results[1]).toMatchObject({
      operation: 'updateEntity',
      data: { label: 'Main', balance: 15 },
    });
  });

  it('reads an updated mutual strongly consistently', async () => {
    const getMutual = vi.fn(async () => ({
      mutualId: 'm1',
      data: { title: 'Maths' },
      mutualData: { name: 'Ada' },
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      mutualUpdatedAt: '2026-12-19T00:00:01.000Z',
    }));
    const mutualService = {
      prepareUpdateMutual: vi.fn(async () => ({
        mutual: { mutualId: 'm1' },
        TransactItems: [{ Update: { TableName: 't', Key: {} } }],
        parsedMutualPayload: { name: 'Ada' },
      })),
      getMutual,
    };
    const { service } = buildService(mutualService);

    const { results } = await service.executeTransaction([
      {
        operation: 'updateMutual',
        byEntityType: student,
        byEntityId: 's1',
        entityType: course,
        entityId: 'c1',
        payload: { name: 'Ada' },
      },
    ]);

    expect(getMutual).toHaveBeenCalledWith({
      byEntityType: student,
      byEntityId: 's1',
      entityType: course,
      entityId: 'c1',
      consistentRead: true,
    });
    expect(results[0]).toMatchObject({
      operation: 'updateMutual',
      mutualData: { name: 'Ada' },
    });
  });
});

// Commit-ordered updatedAt: an update whose stamp lost to one a write that
// started later committed runs again, stamped past the stored stamp the
// failed condition returned, with no extra read.
describe('TransactionService: commit-ordered updatedAt', () => {
  it('runs again past a stamp that committed first', async () => {
    const ahead = new Date(Date.now() + 60_000).toISOString();
    const transactWriteItems = vi
      .fn()
      .mockRejectedValueOnce(
        new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [
            {
              Code: 'ConditionalCheckFailed',
              Item: { updatedAt: { S: ahead } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce({});
    const entityRepository = {
      TABLE_NAME: 't',
      toUpdate: vi.fn((input: { updatedAt: string }) => ({
        UpdateExpression: 'SET #data.#label = :label, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#data': 'data',
          '#label': 'label',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':label': { S: 'Main' },
          ':updatedAt': { S: input.updatedAt },
        },
      })),
      getEntity: vi.fn(async () => ({ data: { label: 'Main' } })),
    };
    const service = new TransactionService(
      EntityConfig,
      [],
      entityRepository as never,
      { transactWriteItems } as never,
      vi.fn(async () => {}) as never,
      {} as never,
      {} as never,
    );

    await service.executeTransaction([
      {
        operation: 'updateEntity',
        entityType: wallet,
        entityId: 'w1',
        payload: { label: 'Main' },
      },
    ]);

    expect(transactWriteItems).toHaveBeenCalledTimes(2);
    const second = transactWriteItems.mock.calls[1][0].TransactItems[0].Update;
    expect(second.ExpressionAttributeValues[':updatedAt'].S).toBe(
      new Date(Date.parse(ahead) + 1).toISOString(),
    );
    expect(second.ConditionExpression).toContain('#updatedAt < :updatedAt');
  });

  // As a standalone write does after repeated losses: the last run is
  // written without the stamp's condition rather than failing.
  it('writes the last run unordered after losing on stamps', async () => {
    // Each later than the stamp the run before it wrote past.
    const ahead = (minutes: number) =>
      new Date(Date.now() + minutes * 60_000).toISOString();
    const lostOnStamp = (minutes: number) =>
      new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: [
          {
            Code: 'ConditionalCheckFailed',
            Item: { updatedAt: { S: ahead(minutes) } },
          },
        ],
      });
    const transactWriteItems = vi
      .fn()
      .mockRejectedValueOnce(lostOnStamp(1))
      .mockRejectedValueOnce(lostOnStamp(2))
      .mockResolvedValueOnce({});
    const entityRepository = {
      TABLE_NAME: 't',
      toUpdate: vi.fn((input: { updatedAt: string }) => ({
        UpdateExpression: 'SET #updatedAt = :updatedAt',
        ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
        ExpressionAttributeValues: { ':updatedAt': { S: input.updatedAt } },
      })),
      getEntity: vi.fn(async () => ({ data: { label: 'Main' } })),
    };
    const service = new TransactionService(
      EntityConfig,
      [],
      entityRepository as never,
      { transactWriteItems } as never,
      vi.fn(async () => {}) as never,
      {} as never,
      {} as never,
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await service.executeTransaction([
      {
        operation: 'updateEntity',
        entityType: wallet,
        entityId: 'w1',
        payload: { label: 'Main' },
      },
    ]);
    warn.mockRestore();

    expect(transactWriteItems).toHaveBeenCalledTimes(3);
    const last = transactWriteItems.mock.calls[2][0].TransactItems[0].Update;
    expect(last.ConditionExpression).toBe('attribute_exists(PK)');
    expect(last.ExpressionAttributeValues).not.toHaveProperty(':stampType');
  });
});
