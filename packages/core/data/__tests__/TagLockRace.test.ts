import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler } from '../../processors/tag-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// Tag events for one entity, on DynamoDB: a second event arrives while the
// first holds the lock and has already read the entity. It marks the lock
// pending and finishes; the first sees the mark when it tries to release,
// reads the entity again and writes its latest tags. A redelivery of the
// first event, meanwhile, is retried rather than marking its own lock.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const ITEM = 'item' as unknown as EntityType;

// The tag processor's first call waits until the test lets it go.
let calls = 0;
let letGo: () => void = () => {};
const paused = new Promise<void>((resolve) => {
  letGo = resolve;
});

const container = new DependencyContainer({
  EntityConfig: {
    item: createEntityConfig({
      name: 'item',
      displayName: 'Item',
      baseSchema: z.object({ status: z.string() }).partial(),
      tags: [
        {
          name: 'status',
          processor: async (entity: { data: { status?: string } }) => {
            calls++;
            if (calls === 1) await paused;
            return [{ group: entity.data.status }];
          },
        },
      ],
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [ITEM],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);

// A Lambda context with time left, so the holder takes marks.
const lambda = { getRemainingTimeInMillis: () => 30_000 };

const tagEvent = (entityId: string, messageId: string) =>
  ({
    Records: [
      {
        messageId,
        body: JSON.stringify({ detail: { entityType: ITEM, entityId } }),
      },
    ],
  }) as never;

describe('two tag events for one entity at once', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('ends with the latest tags, with neither event waiting or retried', async () => {
    const { entityId } = await container.entityRepository.createEntity(ITEM, {
      status: 'DRAFT',
    });
    const id = entityId as string;

    // A takes the lock, reads DRAFT, and is held in the tag processor.
    const first = handler(container)(tagEvent(id, 'first'), lambda);
    await vi.waitFor(() => expect(calls).toBe(1));

    // The entity changes, and its event arrives while A holds the lock.
    await container.entityRepository.updateEntity(ITEM, id, {
      data: { status: 'OPEN' },
    });
    expect(await handler(container)(tagEvent(id, 'second'), lambda)).toEqual({
      batchItemFailures: [],
    });

    // A redelivery of A's own event doesn't mark A's lock: A may be about
    // to stop, and this copy is what would cover it. It's retried instead.
    expect(await handler(container)(tagEvent(id, 'first'), lambda)).toEqual({
      batchItemFailures: [{ itemIdentifier: 'first' }],
    });

    letGo();
    expect(await first).toEqual({ batchItemFailures: [] });

    const tags = await container.tagRepository.getExistingTags({
      entityType: ITEM,
      entityId: id,
      tagName: 'status',
    });
    expect(tags.map((tag) => tag.group)).toEqual(['OPEN']);
    // A read the entity twice, and released the lock.
    expect(calls).toBe(2);
    const lock = await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TAG#${ITEM}#${id}` }, SK: { S: '#LOCK#' } },
      ConsistentRead: true,
    });
    expect(lock.Item).toBeUndefined();
  });
});
