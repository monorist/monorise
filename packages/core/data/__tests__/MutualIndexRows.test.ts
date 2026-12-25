import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { MUTUAL_REPLICATION_INDEX } from '../../configs/service.config';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';
import type { Mutual } from '../Mutual';

// A relationship's rows under its two entities stay out of
// MUTUAL_REPLICATION_INDEX: every write to one would write that index too, and
// only a relationship's synthetic entity (`asEntity`) needs to be found there.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: createMockEntityConfig() as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: Object.values(MockEntityType) as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);

const USER = MockEntityType.USER as unknown as EntityType;
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;
type Link = Mutual<EntityType, EntityType, Record<string, unknown>>;
type Row = Record<string, AttributeValue>;

const link = (productId: string, userId: string): Promise<Link> =>
  container.mutualRepository.createMutual(
    PRODUCT,
    productId,
    { name: 'before' },
    USER,
    userId,
    { name: 'before' },
  );

const rowKeys = (mutual: Link) => [
  { PK: { S: mutual.byFullEntityId }, SK: { S: mutual.fullEntityId } },
  { PK: { S: mutual.fullEntityId }, SK: { S: mutual.byFullEntityId } },
];
const get = async (Key: Row) =>
  (
    await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key,
      ConsistentRead: true,
    })
  ).Item;
const rows = (mutual: Link) => Promise.all(rowKeys(mutual).map(get));

const indexed = async (mutual: Link) =>
  (
    await dynamodbClient.query({
      TableName: TABLE_NAME,
      IndexName: MUTUAL_REPLICATION_INDEX,
      KeyConditionExpression: 'R2PK = :pk',
      ExpressionAttributeValues: { ':pk': { S: mutual.mainPk } },
    })
  ).Items ?? [];

/** Gives the rows the key that older versions wrote. */
const asOlderVersion = (mutual: Link) =>
  Promise.all(
    rowKeys(mutual).map((Key) =>
      dynamodbClient.updateItem({
        TableName: TABLE_NAME,
        Key,
        UpdateExpression: 'SET R2SK = :sk',
        ExpressionAttributeValues: { ':sk': Key.PK },
      }),
    ),
  );

const replicate = async (record: Record<string, unknown>) => {
  const result = await replicationHandler(container)({
    Records: [record],
  } as never);
  expect(result.batchItemFailures).toEqual([]);
};
const metadataKeys = (pk: string) => ({
  PK: { S: pk },
  SK: { S: '#METADATA#' },
});
const removeMain = async (mutual: Link) => {
  await dynamodbClient.deleteItem({
    TableName: TABLE_NAME,
    Key: mutual.mainKeys() as never,
  });
  await replicate({
    eventName: 'REMOVE',
    dynamodb: {
      Keys: metadataKeys(mutual.mainPk),
      OldImage: mutual.toItem(),
      SequenceNumber: '1',
    },
  });
};
const entityChanged = (pk: string) => {
  const [entityType, entityId] = pk.split('#');
  return replicate({
    eventName: 'MODIFY',
    dynamodb: {
      Keys: metadataKeys(pk),
      NewImage: {
        ...metadataKeys(pk),
        entityType: { S: entityType },
        entityId: { S: entityId },
        data: { M: { name: { S: 'after' } } },
        updatedAt: { S: '2099-01-01T00:00:00.000Z' },
      },
      SequenceNumber: '1',
    },
  });
};

describe("a relationship's rows and the mutual replication index", () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);
  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  });

  it("keeps a new relationship's rows out of the index", async () => {
    const mutual = await link('p1', 'u1');

    expect(await indexed(mutual)).toEqual([]);
    // Still says which relationship it belongs to, for clean-up.
    for (const row of await rows(mutual)) {
      expect(row?.R2PK?.S).toBe(mutual.mainPk);
    }
  });

  it('deletes both rows when the relationship is removed', async () => {
    const mutual = await link('p2', 'u2');
    await removeMain(mutual);
    expect(await rows(mutual)).toEqual([undefined, undefined]);
  });

  it('warns when the removed item comes without its old image', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mutual = await link('p7', 'u7');
      await removeMain(mutual);
      expect(warn).not.toHaveBeenCalled();

      await replicate({
        eventName: 'REMOVE',
        dynamodb: { Keys: metadataKeys(mutual.mainPk), SequenceNumber: '1' },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(mutual.mainPk));
    } finally {
      warn.mockRestore();
    }
  });

  it('deletes rows an older version wrote', async () => {
    const mutual = await link('p3', 'u3');
    await asOlderVersion(mutual);
    expect(await indexed(mutual)).toHaveLength(2);

    await removeMain(mutual);
    expect(await rows(mutual)).toEqual([undefined, undefined]);
  });

  it('leaves the rows of a relationship created again since', async () => {
    const first = await link('p4', 'u4');
    await container.mutualRepository.deleteMutual(PRODUCT, 'p4', USER, 'u4');
    const second = await link('p4', 'u4');

    await removeMain(first);
    for (const row of await rows(second)) {
      expect(row?.R2PK?.S).toBe(second.mainPk);
    }
  });

  it("takes an older version's row out of the index as its entity's data is refreshed", async () => {
    const mutual = await link('p5', 'u5');
    await asOlderVersion(mutual);

    await entityChanged(mutual.fullEntityId);

    // The row under the product holds the user's data.
    const [underProduct, underUser] = await rows(mutual);
    expect(underProduct?.data?.M?.name?.S).toBe('after');
    expect(underProduct?.R2SK).toBeUndefined();
    expect(underProduct?.R2PK?.S).toBe(mutual.mainPk);
    expect(underUser?.data?.M?.name?.S).toBe('before');
    expect(await indexed(mutual)).toHaveLength(1);
  });

  it("still refreshes and removes a relationship's synthetic entity", async () => {
    const mutual = await link('p6', 'u6');
    const synthetic = {
      PK: { S: 'membership#m6' },
      SK: { S: '#METADATA#' },
    };
    await dynamodbClient.putItem({
      TableName: TABLE_NAME,
      Item: {
        ...synthetic,
        R2PK: { S: mutual.mainPk },
        R2SK: synthetic.PK,
        data: { M: { role: { S: 'before' } } },
        updatedAt: { S: '2020-01-01T00:00:00.000Z' },
      },
    });

    await replicate({
      eventName: 'MODIFY',
      dynamodb: {
        Keys: metadataKeys(mutual.mainPk),
        NewImage: {
          ...mutual.toItem(),
          mutualData: { M: { role: { S: 'after' } } },
          mutualUpdatedAt: { S: '2099-01-01T00:00:00.000Z' },
        },
        SequenceNumber: '1',
      },
    });
    const refreshed = await get(synthetic);
    expect(refreshed?.data?.M?.role?.S).toBe('after');
    expect(refreshed?.R2SK).toEqual(synthetic.PK);

    await removeMain(mutual);
    expect(await get(synthetic)).toBeUndefined();
  });
});
