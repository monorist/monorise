import { TransactionConflictException } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import type { DependencyContainer } from '../services/DependencyContainer';
import { handler } from './replication-processor';

// When an entity is removed, replication deletes its replicas, found through
// an index that can lag. A UNIQUE# row the delete freed may already belong to
// another entity, so each delete holds only while the row still points at
// the removed item.

describe('replication processor — removing an entity', () => {
  it('deletes each replica only while it still belongs to the removed entity', async () => {
    const dynamodbClient = {
      // The index still lists the freed unique row under the removed entity.
      query: vi.fn().mockResolvedValue({
        Items: [
          {
            PK: { S: 'UNIQUE#username#ann' },
            SK: { S: 'user' },
            R1PK: { S: 'user#u1' },
          },
        ],
      }),
      deleteItem: vi.fn().mockResolvedValue({}),
    };
    const container = {
      coreTable: 'table',
      dynamodbClient,
    } as unknown as DependencyContainer;

    const result = await handler(container)({
      Records: [
        {
          eventName: 'REMOVE',
          dynamodb: {
            Keys: { PK: { S: 'user#u1' }, SK: { S: '#METADATA#' } },
          },
        },
      ],
    } as never);

    expect(result.batchItemFailures).toEqual([]);
    expect(dynamodbClient.deleteItem).toHaveBeenCalledWith(
      expect.objectContaining({
        Key: { PK: { S: 'UNIQUE#username#ann' }, SK: { S: 'user' } },
        ConditionExpression: '#RPK = :RPK',
        ExpressionAttributeNames: { '#RPK': 'R1PK' },
        ExpressionAttributeValues: { ':RPK': { S: 'user#u1' } },
      }),
    );
  });
});

// Lambda retries from the earliest failure reported, so a failed record must
// not keep the others in its batch from being replicated.
describe('replication processor — batches', () => {
  const T1 = '2026-01-01T00:00:00.000Z';
  const modified = (id: string, SequenceNumber: string) => ({
    eventName: 'MODIFY',
    dynamodb: {
      SequenceNumber,
      Keys: { PK: { S: `user#${id}` }, SK: { S: '#METADATA#' } },
      NewImage: {
        PK: { S: `user#${id}` },
        SK: { S: '#METADATA#' },
        entityType: { S: 'user' },
        entityId: { S: id },
        data: { M: {} },
        updatedAt: { S: T1 },
      },
    },
  });
  const removed = {
    eventName: 'REMOVE',
    dynamodb: {
      SequenceNumber: '1',
      Keys: { PK: { S: 'user#u1' }, SK: { S: '#METADATA#' } },
    },
  };
  const run = (dynamodbClient: object, Records: unknown[]) =>
    handler({
      coreTable: 'table',
      dynamodbClient,
      searchRepository: { searchConfig: () => undefined },
    } as unknown as DependencyContainer)({ Records } as never);

  // Two pages of replicas. Fails rather than looping if page one is asked
  // for again.
  const pagedQuery = () => {
    const nextKey = { PK: { S: 'post#p1' }, SK: { S: 'user#u1' } };
    let firstPageReads = 0;
    return vi.fn(async (input: { ExclusiveStartKey?: unknown }) => {
      if (input.ExclusiveStartKey) {
        expect(input.ExclusiveStartKey).toEqual(nextKey);
        return { Items: [{ PK: { S: 'post#p2' }, SK: { S: 'user#u1' } }] };
      }
      if (++firstPageReads > 1) throw new Error('read page one again');
      return {
        Items: [{ PK: { S: 'post#p1' }, SK: { S: 'user#u1' } }],
        LastEvaluatedKey: nextKey,
      };
    });
  };
  const keysOf = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls.map(([input]) => input.Key.PK.S);

  it('updates the replicas on every page of the index', async () => {
    const updateItem = vi.fn().mockResolvedValue({});
    const result = await run({ query: pagedQuery(), updateItem }, [
      modified('u1', '1'),
    ]);

    expect(result.batchItemFailures).toEqual([]);
    expect(keysOf(updateItem)).toEqual(['post#p1', 'post#p2']);
  });

  it('deletes the replicas on every page of the index', async () => {
    const deleteItem = vi.fn().mockResolvedValue({});
    const result = await run({ query: pagedQuery(), deleteItem }, [removed]);

    expect(result.batchItemFailures).toEqual([]);
    expect(keysOf(deleteItem)).toEqual(['post#p1', 'post#p2']);
  });

  it('reports a failed record and still replicates the ones after it', async () => {
    const query = vi.fn(async (input: { ExpressionAttributeValues: any }) => ({
      Items: [
        {
          PK: { S: `copy-of-${input.ExpressionAttributeValues[':R1PK'].S}` },
          SK: { S: 'x' },
        },
      ],
    }));
    const updateItem = vi.fn(async (input: { Key: any }) => {
      if (input.Key.PK.S === 'copy-of-user#u2') throw new Error('throttled');
      return {};
    });
    const result = await run({ query, updateItem }, [
      modified('u1', '1'),
      modified('u2', '2'),
      modified('u3', '3'),
    ]);

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '2' }]);
    expect(keysOf(updateItem)).toContain('copy-of-user#u3');
  });

  // A copy that a transaction is writing at that moment rejects the update.
  // Unlike a failed condition, it's still stale, so it has to be retried.
  it('reports a copy held by a transaction, and updates it on the retry', async () => {
    const query = vi.fn().mockResolvedValue({
      Items: [{ PK: { S: 'post#p1' }, SK: { S: 'user#u1' } }],
    });
    const updateItem = vi
      .fn()
      .mockRejectedValueOnce(
        new TransactionConflictException({
          message: 'Transaction is ongoing for the item',
          $metadata: {},
        }),
      )
      .mockResolvedValue({});
    const records = [modified('u1', '1')];

    const first = await run({ query, updateItem }, records);
    expect(first.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);

    const retry = await run({ query, updateItem }, records);
    expect(retry.batchItemFailures).toEqual([]);
    expect(keysOf(updateItem)).toEqual(['post#p1', 'post#p1']);
  });
});
