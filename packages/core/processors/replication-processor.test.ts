import {
  ConditionalCheckFailedException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import { resolveSearchConfig } from '@monorise/base';
import { describe, expect, it, vi } from 'vitest';
import { EntityRepository } from '../data/Entity';
import type { DependencyContainer } from '../services/DependencyContainer';
import { handler } from './replication-processor';

const entityRepository = new EntityRepository(
  { user: { uniqueFields: ['username'] } } as never,
  'table',
  {} as never,
  [],
);
const LIST_ROW = 'LIST#user';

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
      // No entity under the id since.
      getItem: vi.fn().mockResolvedValue({}),
      deleteItem: vi.fn().mockResolvedValue({}),
    };
    const container = {
      coreTable: 'table',
      dynamodbClient,
      entityRepository,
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

  // A retried removal can run after the entity was created again under the
  // same id. Its rows were created at or after it was.
  it('keeps the rows of an entity created again under the id', async () => {
    const since = '2026-01-02T00:00:00.000Z';
    const dynamodbClient = {
      query: vi.fn().mockResolvedValue({ Items: [] }),
      getItem: vi.fn().mockResolvedValue({ Item: { createdAt: { S: since } } }),
      deleteItem: vi.fn().mockResolvedValue({}),
    };
    const result = await handler({
      coreTable: 'table',
      dynamodbClient,
      entityRepository,
    } as unknown as DependencyContainer)({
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
    expect(dynamodbClient.getItem).toHaveBeenCalledWith(
      expect.objectContaining({
        Key: { PK: { S: 'user#u1' }, SK: { S: '#METADATA#' } },
        ConsistentRead: true,
      }),
    );
    expect(dynamodbClient.deleteItem).toHaveBeenCalledWith(
      expect.objectContaining({
        Key: { PK: { S: LIST_ROW }, SK: { S: 'user#u1' } },
        // A link by the linked entity's createdAt it keeps, or by when it
        // was made; a copy by the entity's createdAt it holds.
        ConditionExpression:
          '#RPK = :RPK AND NOT ((attribute_exists(#R2PK) AND attribute_exists(#entityCreatedAt) AND #entityCreatedAt = :since) OR (attribute_exists(#R2PK) AND attribute_not_exists(#entityCreatedAt) AND #createdAt >= :since) OR (attribute_not_exists(#R2PK) AND #createdAt = :since))',
        ExpressionAttributeValues: {
          ':RPK': { S: 'user#u1' },
          ':since': { S: since },
        },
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
      dynamodbClient: {
        getItem: vi.fn().mockResolvedValue({}),
        ...dynamodbClient,
      },
      searchRepository: { searchConfig: () => undefined },
      entityRepository,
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
  // The copies found through the index. Each change or removal also reaches
  // the entity's list row, by key.
  const keysOf = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls
      .map(([input]) => input.Key.PK.S)
      .filter((pk) => pk !== LIST_ROW);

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

  it.each(['CONN#c1', 'TICKET#t1'])(
    "looks for no entity copies of a WebSocket record's: %s",
    async (pk) => {
      const Keys = { PK: { S: pk }, SK: { S: '#METADATA#' } };
      const getItem = vi.fn();
      const deleteItem = vi.fn().mockResolvedValue({});
      const updateItem = vi.fn();
      const query = vi
        .fn()
        .mockResolvedValueOnce({ Items: [] })
        .mockResolvedValue({
          Items: [{ PK: { S: 'SUB#EPHEMERAL#x' }, SK: { S: pk } }],
        });
      const image = { ...Keys, updatedAt: { S: T1 } };
      const client = { query, getItem, deleteItem, updateItem };
      // Apart: in one batch, the removal supersedes the change.
      for (const record of [
        { eventName: 'MODIFY', dynamodb: { Keys, NewImage: image } },
        { eventName: 'REMOVE', dynamodb: { Keys, OldImage: image } },
      ]) {
        const result = await run(client, [record]);
        expect(result.batchItemFailures).toEqual([]);
      }

      expect(updateItem).not.toHaveBeenCalled();
      expect(getItem).not.toHaveBeenCalled();
      // Its subscriptions, found through the index, and nothing else.
      expect(deleteItem.mock.calls.map(([input]) => input.Key.PK.S)).toEqual([
        'SUB#EPHEMERAL#x',
      ]);
    },
  );

  // The rows are how a retry finds the relationships again.
  it("keeps a removed entity's rows when its relationship can't be removed yet", async () => {
    const deleteItem = vi.fn(async (input: { Key: any }) => {
      if (input.Key.PK.S === 'MUTUAL#m1') throw new Error('throttled');
      return {};
    });
    const dynamodbClient = {
      query: vi.fn().mockResolvedValue({
        Items: [{ PK: { S: 'post#p1' }, SK: { S: 'user#u1' } }],
      }),
      getItem: vi.fn().mockResolvedValue({
        Item: { R1PK: { S: 'user#u1' }, R2PK: { S: 'MUTUAL#m1' } },
      }),
      deleteItem,
    };
    const result = await run(dynamodbClient, [removed]);

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
    expect(keysOf(deleteItem)).toEqual(['MUTUAL#m1']);
  });

  it('reports a failed record and still replicates the ones after it', async () => {
    const query = vi.fn(async (input: { ExpressionAttributeValues: any }) => ({
      Items: [
        {
          PK: { S: `copy-of-${input.ExpressionAttributeValues[':RPK'].S}` },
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

  // A row that a transaction is writing at that moment rejects the write.
  // Unlike a failed condition, it's still stale, so it has to be retried.
  describe('when a transaction is writing a row', () => {
    const conflict = () =>
      new TransactionConflictException({
        message: 'Transaction is ongoing for the item',
        $metadata: {},
      });
    const query = vi.fn().mockResolvedValue({
      Items: [{ PK: { S: 'post#p1' }, SK: { S: 'user#u1' } }],
    });

    it('updates the copy in the same run', async () => {
      const updateItem = vi
        .fn()
        .mockRejectedValueOnce(conflict())
        .mockResolvedValue({});
      const result = await run({ query, updateItem }, [modified('u1', '1')]);

      expect(result.batchItemFailures).toEqual([]);
      expect(keysOf(updateItem)).toEqual(['post#p1', 'post#p1']);
    });

    it('leaves a copy that took something newer meanwhile', async () => {
      const updateItem = vi
        .fn()
        .mockRejectedValueOnce(conflict())
        .mockImplementation(async (input: { Key: any }) => {
          if (input.Key.PK.S !== 'post#p1') return {};
          throw new ConditionalCheckFailedException({
            message: 'The conditional request failed',
            $metadata: {},
          });
        });
      const result = await run({ query, updateItem }, [modified('u1', '1')]);

      expect(result.batchItemFailures).toEqual([]);
      expect(keysOf(updateItem)).toEqual(['post#p1', 'post#p1']);
    });

    // The transaction can be creating the entity again, which only the
    // record's own retry checks for.
    it("doesn't try a delete again in the same run", async () => {
      const deleteItem = vi.fn(async (input: { Key: any }) => {
        if (input.Key.PK.S === 'post#p1') throw conflict();
        return {};
      });
      const result = await run({ query, deleteItem }, [removed]);

      expect(result.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
      expect(keysOf(deleteItem)).toEqual(['post#p1']);
    });

    it('reports the record, and logs why, when it goes on', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const updateItem = vi.fn().mockRejectedValue(conflict());
      const result = await run({ query, updateItem }, [modified('u1', '1')]);

      expect(result.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
      const tries = keysOf(updateItem).filter((pk) => pk === 'post#p1');
      expect(tries).toHaveLength(3);
      expect(logged).toHaveBeenCalledWith(
        '====REPLICATION_ERROR',
        expect.objectContaining({
          lastError: expect.objectContaining({
            name: 'TransactionConflictException',
          }),
        }),
      );
      logged.mockRestore();
    });
  });

  // Each record holds its item's full state, so of several changes to one
  // item in a batch, only the last needs copying.
  describe('with several changes to one item', () => {
    const at = (id: string, SequenceNumber: string, title: string) => {
      const record = modified(id, SequenceNumber);
      return {
        ...record,
        dynamodb: {
          ...record.dynamodb,
          NewImage: {
            ...record.dynamodb.NewImage,
            data: { M: { title: { S: title } } },
            updatedAt: { S: `2026-01-01T00:00:0${SequenceNumber}.000Z` },
          },
        },
      };
    };
    const oneCopyEach = () =>
      vi.fn(async (input: { ExpressionAttributeValues: any }) => ({
        Items: [
          {
            PK: { S: `copy-of-${input.ExpressionAttributeValues[':RPK'].S}` },
            SK: { S: 'x' },
          },
        ],
      }));
    const written = (mock: ReturnType<typeof vi.fn>) =>
      mock.mock.calls
        .filter(([input]) => input.Key.PK.S !== LIST_ROW)
        .map(([input]) => [
          input.Key.PK.S,
          input.ExpressionAttributeValues[':data'].M.title.S,
        ]);

    it('copies only the last, and each other item its own', async () => {
      const query = oneCopyEach();
      const updateItem = vi.fn().mockResolvedValue({});
      const result = await run({ query, updateItem }, [
        at('u1', '1', 'first'),
        at('u2', '2', 'other'),
        at('u1', '3', 'second'),
        at('u1', '4', 'last'),
      ]);

      expect(result.batchItemFailures).toEqual([]);
      expect(query).toHaveBeenCalledTimes(2);
      expect(written(updateItem)).toEqual([
        ['copy-of-user#u2', 'other'],
        ['copy-of-user#u1', 'last'],
      ]);
    });

    it('copies nothing for an item deleted later in the batch, and deletes its copies', async () => {
      const updateItem = vi.fn().mockResolvedValue({});
      const deleteItem = vi.fn().mockResolvedValue({});
      const result = await run(
        { query: oneCopyEach(), updateItem, deleteItem },
        [
          at('u1', '1', 'first'),
          {
            ...removed,
            dynamodb: { ...removed.dynamodb, SequenceNumber: '2' },
          },
        ],
      );

      expect(result.batchItemFailures).toEqual([]);
      expect(updateItem).not.toHaveBeenCalled();
      expect(keysOf(deleteItem)).toEqual(['copy-of-user#u1']);
    });

    it('still deletes, then copies, for an item re-created and edited after its delete', async () => {
      const updateItem = vi.fn().mockResolvedValue({});
      const deleteItem = vi.fn().mockResolvedValue({});
      await run({ query: oneCopyEach(), updateItem, deleteItem }, [
        removed,
        { ...at('u1', '2', 'again'), eventName: 'INSERT' },
        at('u1', '3', 'edited'),
      ]);

      expect(keysOf(deleteItem)).toEqual(['copy-of-user#u1']);
      expect(written(updateItem)).toEqual([['copy-of-user#u1', 'edited']]);
      expect(deleteItem.mock.invocationCallOrder[0]).toBeLessThan(
        updateItem.mock.invocationCallOrder[0],
      );
    });

    it("syncs every change's search words", async () => {
      const writeRows = vi.fn().mockResolvedValue(undefined);
      const rename = (from: string, to: string, SequenceNumber: string) => {
        const record = at('u1', SequenceNumber, to);
        return {
          ...record,
          dynamodb: {
            ...record.dynamodb,
            OldImage: {
              ...record.dynamodb.NewImage,
              data: { M: { title: { S: from } } },
            },
          },
        };
      };
      await handler({
        coreTable: 'table',
        dynamodbClient: {
          query: oneCopyEach(),
          updateItem: vi.fn().mockResolvedValue({}),
        },
        searchRepository: {
          searchConfig: () =>
            resolveSearchConfig({ fields: [{ field: 'title' }] }),
          writeRows,
          rowKeys: (type: string, id: string, word: string) => ({
            PK: { S: `SEARCH#${type}` },
            SK: { S: `${word}#${id}` },
          }),
        },
        entityRepository,
      } as unknown as DependencyContainer)({
        Records: [
          rename('apple', 'banana', '1'),
          rename('banana', 'cherry', '2'),
        ],
      } as never);

      expect(
        writeRows.mock.calls.map(([, add, remove]) => [add, remove]),
      ).toEqual([
        [['banana'], ['apple']],
        [['cherry'], ['banana']],
      ]);
    });
  });
});
