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
