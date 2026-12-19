import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { TagRepository } from '../Tag';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const tagRepository = new TagRepository(TABLE_NAME, dynamodbClient);
const entityType = 'user' as unknown as EntityType;

const putLock = (entityId: string, expiresAt: number) =>
  dynamodbClient.putItem({
    TableName: TABLE_NAME,
    Item: {
      PK: { S: `TAG#${entityType}#${entityId}` },
      SK: { S: '#LOCK#' },
      expiresAt: { N: `${expiresAt}` },
    },
  });

const nowInSeconds = () => Math.floor(Date.now() / 1000);

describe('TagRepository lock', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  });

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  });

  it('takes a free lock and refuses it while it is held', async () => {
    await tagRepository.createLock({ entityType, entityId: 'u1' });

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u1' }),
    ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
  });

  it('takes a lock that expired but has not been deleted yet', async () => {
    // A worker that crashed or timed out leaves its lock behind, and TTL
    // deletes it only some time after it expires.
    await putLock('u2', nowInSeconds() - 5);

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u2' }),
    ).resolves.toBeUndefined();

    const { Item } = await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TAG#${entityType}#u2` }, SK: { S: '#LOCK#' } },
      ConsistentRead: true,
    });
    expect(Number(Item?.expiresAt?.N)).toBeGreaterThan(nowInSeconds());
  });

  it('expires after the given number of seconds', async () => {
    const before = nowInSeconds();
    await tagRepository.createLock({
      entityType,
      entityId: 'u4',
      expiresInSeconds: 35,
    });

    const { Item } = await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: { PK: { S: `TAG#${entityType}#u4` }, SK: { S: '#LOCK#' } },
      ConsistentRead: true,
    });
    const expiresAt = Number(Item?.expiresAt?.N);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 35);
    expect(expiresAt).toBeLessThanOrEqual(nowInSeconds() + 35);
  });

  it('can be taken again once released', async () => {
    await tagRepository.createLock({ entityType, entityId: 'u3' });
    await tagRepository.deleteLock({ entityType, entityId: 'u3' });

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u3' }),
    ).resolves.toBeUndefined();
  });
});
